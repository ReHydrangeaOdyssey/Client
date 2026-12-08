use super::{PlacedCombatant, RestoredWave, SkillReservation, wave_actions::can_act};
use crate::assets::{
    master_source::{AdditionalEffect, QuestMainComponent},
    skill_code::Stats,
};
use crate::quest::runtime::{healing, order, queue::Side};
use game_logic::{
    Error,
    model::{
        BuffDebuffEffectState, SkillEffectID, SkillMasterDataEffectData as Data, SkillStatTarget,
        SkillTargetConditionID, SkillTargetRange, SkillTargetSide, StatusAbnormalityID,
    },
    status_abnormality,
};

fn stat_correction(
    mut state: BuffDebuffEffectState,
    stat: SkillStatTarget,
    effect: SkillEffectID,
    bonus: f32,
) -> Result<BuffDebuffEffectState, Error> {
    let (attack, defense) = match effect {
        SkillEffectID::Buff => (&mut state.attack_buff, &mut state.defense_buff),
        SkillEffectID::Debuff => (&mut state.attack_debuff, &mut state.defense_debuff),
        _ => return Err(Error::InvalidValue("Quest stat Skill effect")),
    };
    if !bonus.is_finite() || bonus < 0.0 || stat == SkillStatTarget::None {
        return Err(Error::InvalidValue("Quest stat Skill magnitude or target"));
    }
    // New correction = existing correction + (authored magnitude × Skill power).
    if matches!(
        stat,
        SkillStatTarget::Attack | SkillStatTarget::AttackDefense
    ) {
        *attack += bonus;
    }
    if matches!(
        stat,
        SkillStatTarget::Defense | SkillStatTarget::AttackDefense
    ) {
        *defense += bonus;
    }
    if !attack.is_finite() || !defense.is_finite() {
        return Err(Error::ArithmeticOverflow);
    }
    Ok(state)
}

pub(super) fn primary_candidate(
    main: &QuestMainComponent,
    caster: u32,
    target: &PlacedCombatant,
) -> bool {
    let actor = &target.battle.actor;
    let skill = &main.component.effect;
    if (skill.target_side == SkillTargetSide::SelfTarget && target.instance_id != caster)
        || !main.matches_attribute(actor.attribute)
    {
        return false;
    }
    match &skill.effect_data {
        Some(Data::Heal(data)) if data.can_heal_incapacitated => {
            data.heal_rate > 0.0 && actor.hp.current_hp == 0.0 && actor.hp.max_hp > 0.0
        }
        Some(Data::Heal(_)) => actor.hp.current_hp > 0.0 && actor.hp.current_hp < actor.hp.max_hp,
        Some(Data::StatusAbnormality(data)) => {
            actor.hp.current_hp > 0.0
                && (data.status_abnormality_id == StatusAbnormalityID::Coma
                    || !status_abnormality::contains(actor, data.status_abnormality_id))
        }
        _ => actor.hp.current_hp > 0.0,
    }
}

impl RestoredWave {
    /// Executes a confirmed ally support Skill once, then releases the Skill queue.
    pub fn execute_ally_support_skill(
        &mut self,
        reservation: SkillReservation,
        main: &QuestMainComponent,
        additional: &[AdditionalEffect],
        skill_power: f32,
        mut resists: impl FnMut(u32, StatusAbnormalityID, &mut game_logic::pseudorandom::Random) -> bool,
        can_revive: impl FnMut(u32) -> bool,
    ) -> Result<Vec<u32>, Error> {
        self.execute_ally_support_skill_with_resistance(
            reservation,
            main,
            additional,
            skill_power,
            |target, status, random| resists(target.instance_id, status, random),
            can_revive,
        )
    }

    pub(super) fn execute_ally_support_skill_with_resistance(
        &mut self,
        reservation: SkillReservation,
        main: &QuestMainComponent,
        additional: &[AdditionalEffect],
        skill_power: f32,
        resists: impl FnMut(
            &mut PlacedCombatant,
            StatusAbnormalityID,
            &mut game_logic::pseudorandom::Random,
        ) -> bool,
        can_revive: impl FnMut(u32) -> bool,
    ) -> Result<Vec<u32>, Error> {
        if self.active_skill != Some(reservation)
            || main.component.effect.id != reservation.skill_id
        {
            return Err(Error::InvalidValue("Quest active Skill mismatch"));
        }
        let result = self.execute_support_skill(
            (reservation.instance_id, Side::Ally),
            main,
            additional,
            skill_power,
            resists,
            can_revive,
        );
        self.active_skill = None;
        self.queues.finish_skill();
        result
    }

    pub(super) fn execute_support_skill(
        &mut self,
        (caster, side): (u32, Side),
        main: &QuestMainComponent,
        additional: &[AdditionalEffect],
        skill_power: f32,
        resists: impl FnMut(
            &mut PlacedCombatant,
            StatusAbnormalityID,
            &mut game_logic::pseudorandom::Random,
        ) -> bool,
        can_revive: impl FnMut(u32) -> bool,
    ) -> Result<Vec<u32>, Error> {
        if !skill_power.is_finite()
            || skill_power < 0.0
            || additional
                .iter()
                .any(|effect| matches!(effect, AdditionalEffect::DoubleDamagePerHit { .. }))
        {
            return Err(Error::InvalidValue("Quest support Skill configuration"));
        }
        let targets = match &main.component.effect.effect_data {
            Some(Data::StatCorrection(_)) => {
                self.apply_primary_stat(caster, side, main, skill_power)
            }
            Some(Data::Heal(data)) if !data.can_heal_incapacitated => {
                self.apply_primary_recovery(caster, side, main, skill_power)
            }
            Some(Data::Heal(_)) => self
                .apply_primary_revival(caster, side, main, skill_power, can_revive)
                .map(|target| target.into_iter().collect()),
            Some(Data::StatusAbnormality(_)) => {
                self.apply_primary_status_to_actors(caster, side, main, resists)
            }
            _ => {
                return Err(Error::InvalidValue(
                    "Quest Skill requires a dedicated action path",
                ));
            }
        };
        let targets = targets?;
        for effect in additional {
            self.apply_post_skill_effect(caster, side, effect, skill_power)?;
        }
        Ok(targets)
    }

    pub fn apply_primary_stat(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        skill_power: f32,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::StatCorrection(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest stat Skill"));
        };
        if !matches!(
            skill.target_range,
            SkillTargetRange::Single | SkillTargetRange::All
        ) || skill.target_condition.condition_id != SkillTargetConditionID::None
        {
            return Err(Error::InvalidValue("Quest stat Skill target selection"));
        }
        let (friends, enemies) = match side {
            Side::Ally => (&mut self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&mut self.roster.enemies, &mut self.roster.allies),
        };
        if !friends.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let targets = if skill.target_side == SkillTargetSide::Enemy {
            enemies
        } else {
            friends
        };
        let mut candidates: Vec<_> = targets
            .iter_mut()
            .filter(|target| primary_candidate(main, caster, target))
            .collect();
        candidates.sort_by_key(|target| {
            target
                .occupied_slots
                .iter()
                .min()
                .copied()
                .unwrap_or(target.formation_slot)
        });
        let mut next_random = self.controls.random.clone();
        if skill.target_range == SkillTargetRange::Single {
            game_logic::pseudorandom::shuffle(&mut candidates, &mut next_random);
            candidates.truncate(1);
        }
        let bonus = skill.correction_value * skill_power;
        let changes = candidates
            .into_iter()
            .map(|target| {
                let state = stat_correction(
                    target.battle.actor.buff_debuff_effect.clone(),
                    data.stat_target,
                    skill.effect_id,
                    bonus,
                )?;
                Ok((target, state))
            })
            .collect::<Result<Vec<_>, Error>>()?;
        self.controls.random = next_random;
        Ok(changes
            .into_iter()
            .map(|(target, state)| {
                target.battle.actor.buff_debuff_effect = state;
                status_abnormality::update_buff_state(&mut target.battle.actor);
                target.instance_id
            })
            .collect())
    }

    /// Resolves one status Skill in occupied-slot order. The caller checks resistance
    /// through the same Ability path as other status applications.
    pub fn apply_primary_status(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut resists: impl FnMut(u32, StatusAbnormalityID, &mut game_logic::pseudorandom::Random) -> bool,
    ) -> Result<Vec<u32>, Error> {
        self.apply_primary_status_to_actors(caster, side, main, |target, status, random| {
            resists(target.instance_id, status, random)
        })
    }

    fn apply_primary_status_to_actors(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut resists: impl FnMut(
            &mut PlacedCombatant,
            StatusAbnormalityID,
            &mut game_logic::pseudorandom::Random,
        ) -> bool,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::StatusAbnormality(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest status Skill"));
        };
        if skill.target_side != SkillTargetSide::Enemy
            || skill.target_range != SkillTargetRange::All
        {
            return Err(Error::InvalidValue("Quest status Skill range"));
        }
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &mut self.roster.allies),
        };
        if !friends.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let mut candidates: Vec<_> = enemies
            .iter_mut()
            .filter(|target| primary_candidate(main, caster, target))
            .collect();
        candidates.sort_by_key(|target| {
            target
                .occupied_slots
                .iter()
                .min()
                .copied()
                .unwrap_or(target.formation_slot)
        });
        let mut applied = Vec::new();
        for target in candidates {
            let status = data.status_abnormality_id;
            if !self.controls.random.probability(data.application_rate)
                || resists(target, status, &mut self.controls.random)
            {
                continue;
            }
            if crate::quest::runtime::status::apply(&mut target.battle.actor, status) {
                if status == StatusAbnormalityID::Coma {
                    super::wave_actions::clear_incapacitated_actions(
                        &mut self.queues,
                        &mut self.reserved_skills,
                        &mut self.controls.panels,
                        target.instance_id,
                        &mut self.controls.random,
                    )?;
                    target.battle.timing.enabled = false;
                }
                applied.push(target.instance_id);
            }
        }
        Ok(applied)
    }

    /// Evaluates primary candidates without consuming target-selection PRNG.
    /// The caller supplies any action-specific board or revival restrictions.
    pub fn has_primary_skill_target(
        &self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut allowed: impl FnMut(u32) -> bool,
    ) -> bool {
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &self.roster.allies),
        };
        let skill = &main.component.effect;
        let targets = if skill.target_side == SkillTargetSide::Enemy {
            enemies
        } else {
            friends
        };
        targets.iter().any(|target| {
            primary_candidate(main, caster, target)
                && !self.is_retired(target.instance_id)
                && allowed(target.instance_id)
        })
    }

    /// Applies a normal recovery Skill and returns the healed instance IDs in effect order.
    pub fn apply_primary_recovery(
        &mut self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        skill_power: f32,
    ) -> Result<Vec<u32>, Error> {
        let skill = &main.component.effect;
        let Some(Data::Heal(data)) = &skill.effect_data else {
            return Err(Error::InvalidValue("Quest recovery Skill"));
        };
        if data.can_heal_incapacitated || skill.target_side != SkillTargetSide::Ally {
            return Err(Error::InvalidValue("Quest normal recovery Skill"));
        }
        // Recovery = target maximum HP × (authored recovery rate × Skill power).
        let rate = data.heal_rate * skill_power;
        if !rate.is_finite() || rate < 0.0 {
            return Err(Error::InvalidValue("Quest recovery rate"));
        }
        let targets = match side {
            Side::Ally => &mut self.roster.allies,
            Side::Enemy => &mut self.roster.enemies,
        };
        if !targets.iter().any(|target| target.instance_id == caster) {
            return Err(Error::InvalidFormation);
        }
        let mut candidates: Vec<_> = targets
            .iter()
            .enumerate()
            .filter(|(_, target)| primary_candidate(main, caster, target))
            .map(|(index, target)| {
                (
                    index,
                    *target
                        .occupied_slots
                        .iter()
                        .min()
                        .unwrap_or(&target.formation_slot),
                )
            })
            .collect();
        candidates.sort_by_key(|(_, slot)| *slot);
        let mut next_random = self.controls.random.clone();
        if skill.target_range == SkillTargetRange::Single {
            let positions: Vec<_> = candidates
                .iter()
                .map(|&(index, slot)| (slot, targets[index].battle.actor.hp.clone()))
                .collect();
            let selected = healing::most_damaged(&positions, &mut next_random)?;
            candidates = selected
                .map(|index| vec![candidates[index]])
                .unwrap_or_default();
        } else if skill.target_range != SkillTargetRange::All {
            return Err(Error::InvalidValue("Quest recovery range"));
        }
        let changes = candidates
            .into_iter()
            .map(|(index, _)| {
                let mut hp = targets[index].battle.actor.hp.clone();
                let amount = hp.max_hp * rate;
                healing::heal(&mut hp, amount)?;
                Ok((index, hp))
            })
            .collect::<Result<Vec<_>, Error>>()?;
        self.controls.random = next_random;
        Ok(changes
            .into_iter()
            .map(|(index, hp)| {
                targets[index].battle.actor.hp = hp;
                targets[index].instance_id
            })
            .collect())
    }

    /// Checks a frozen Skill against the current roster without choosing targets or drawing RNG.
    /// The caller supplies any action-specific restrictions on primary targets.
    pub fn can_activate_skill(
        &self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        allowed: impl FnMut(u32) -> bool,
        additional: &[AdditionalEffect],
    ) -> bool {
        let friends = match side {
            Side::Ally => &self.roster.allies,
            Side::Enemy => &self.roster.enemies,
        };
        let Some(source) = friends.iter().find(|placed| placed.instance_id == caster) else {
            return false;
        };
        let actor = &source.battle.actor;
        let skill = &main.component.effect;
        if skill.id == 0
            || !can_act(actor)
            || status_abnormality::contains(actor, StatusAbnormalityID::Silence)
            || !std::iter::once(&actor.skill_state)
                .chain(actor.uf_skill_state.iter())
                .any(|slot| {
                    slot.skill_id == skill.id && slot.activation_count < skill.max_activation_count
                })
        {
            return false;
        }
        self.has_primary_skill_target(caster, side, main, allowed)
            || self.has_additional_skill_target(caster, side, additional)
    }

    pub(super) fn has_additional_skill_target(
        &self,
        caster: u32,
        side: Side,
        additional: &[AdditionalEffect],
    ) -> bool {
        use AdditionalEffect::*;
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &self.roster.allies),
        };
        let Some(actor) = friends
            .iter()
            .find(|placed| placed.instance_id == caster)
            .map(|placed| &placed.battle.actor)
        else {
            return false;
        };
        additional.iter().any(|effect| match effect {
            DoubleDamagePerHit { .. } => false,
            SelfBuff { magnitude, .. } => *magnitude > 0.0,
            HealSelf { .. } => actor.hp.current_hp < actor.hp.max_hp,
            CancelEnemyBuff => enemies.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0
                    && (actor.buff_debuff_effect.attack_buff > 0.0
                        || actor.buff_debuff_effect.defense_buff > 0.0)
            }),
            CancelFriendDebuff => friends.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0
                    && (actor.buff_debuff_effect.attack_debuff > 0.0
                        || actor.buff_debuff_effect.defense_debuff > 0.0)
            }),
            CancelFriendAbnormality => friends.iter().any(|target| {
                let actor = &target.battle.actor;
                actor.hp.current_hp > 0.0 && !actor.status_abnormalities.is_empty()
            }),
        })
    }

    /// Applies one effect in CSV order after the main effect finishes.
    pub fn apply_post_skill_effect(
        &mut self,
        caster: u32,
        side: Side,
        effect: &AdditionalEffect,
        skill_power: f32,
    ) -> Result<(), Error> {
        use AdditionalEffect::*;
        if !skill_power.is_finite() || skill_power < 0.0 {
            return Err(Error::InvalidValue("Quest Skill power multiplier"));
        }
        let living = self
            .roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .count();
        let (friends, enemies) = match side {
            Side::Ally => (&mut self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&mut self.roster.enemies, &mut self.roster.allies),
        };
        let source = friends
            .iter_mut()
            .find(|placed| placed.instance_id == caster)
            .ok_or(Error::InvalidFormation)?;
        match *effect {
            DoubleDamagePerHit { .. } => {
                return Err(Error::InvalidValue("double damage must be applied per hit"));
            }
            SelfBuff { stat, magnitude } if source.battle.actor.hp.current_hp > 0.0 => {
                let actor = &mut source.battle.actor;
                let stat = match stat {
                    Stats::Attack => SkillStatTarget::Attack,
                    Stats::Defense => SkillStatTarget::Defense,
                    Stats::AttackAndDefense => SkillStatTarget::AttackDefense,
                };
                actor.buff_debuff_effect = stat_correction(
                    actor.buff_debuff_effect.clone(),
                    stat,
                    SkillEffectID::Buff,
                    magnitude * skill_power,
                )?;
                status_abnormality::update_buff_state(actor);
            }
            HealSelf { max_hp_rate } if source.battle.actor.hp.current_hp > 0.0 => {
                let hp = &mut source.battle.actor.hp;
                // Recovery = maximum HP × (source recovery rate × Skill power).
                healing::heal(hp, hp.max_hp * (max_hp_rate * skill_power))?;
            }
            CancelEnemyBuff => {
                for target in enemies
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                {
                    let actor = &mut target.battle.actor;
                    actor.buff_debuff_effect.attack_buff = 0.0;
                    actor.buff_debuff_effect.defense_buff = 0.0;
                    status_abnormality::update_buff_state(actor);
                }
            }
            CancelFriendDebuff => {
                for target in friends
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                {
                    let actor = &mut target.battle.actor;
                    actor.buff_debuff_effect.attack_debuff = 0.0;
                    actor.buff_debuff_effect.defense_debuff = 0.0;
                    status_abnormality::update_buff_state(actor);
                }
            }
            CancelFriendAbnormality => {
                let mut targets: Vec<_> = friends
                    .iter_mut()
                    .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
                    .collect();
                targets.sort_by_key(|placed| placed.formation_slot);
                for target in targets {
                    let battle = &mut target.battle;
                    if status_abnormality::contains(&battle.actor, StatusAbnormalityID::Coma) {
                        let wait = order::rewait(
                            battle.timing.speed_current,
                            living,
                            battle.actor.attack,
                            &mut self.controls.random,
                        )?;
                        battle.timing.set(wait)?;
                        battle.timing.enabled = true;
                    }
                    battle.actor.status_abnormalities.clear();
                }
            }
            SelfBuff { .. } | HealSelf { .. } => {}
        }
        Ok(())
    }
}
