use super::{RestoredWave, wave_actions::can_act};
use crate::assets::{
    master_source::{AdditionalEffect, QuestMainComponent},
    skill_code::Stats,
};
use crate::quest::runtime::{healing, order, queue::Side};
use game_logic::{Error, model::StatusAbnormalityID, status_abnormality};

impl RestoredWave {
    /// Evaluates primary candidates without consuming target-selection PRNG.
    /// The caller supplies any action-specific board or revival restrictions.
    pub fn has_primary_skill_target(
        &self,
        caster: u32,
        side: Side,
        main: &QuestMainComponent,
        mut allowed: impl FnMut(u32) -> bool,
    ) -> bool {
        use game_logic::model::{SkillMasterDataEffectData as Data, SkillTargetSide};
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
            let actor = &target.battle.actor;
            if (skill.target_side == SkillTargetSide::SelfTarget && target.instance_id != caster)
                || !main.matches_attribute(actor.attribute)
                || !allowed(target.instance_id)
            {
                return false;
            }
            match &skill.effect_data {
                Some(Data::Heal(data)) if data.can_heal_incapacitated => {
                    data.heal_rate > 0.0 && actor.hp.current_hp == 0.0 && actor.hp.max_hp > 0.0
                }
                Some(Data::Heal(_)) => {
                    actor.hp.current_hp > 0.0 && actor.hp.current_hp < actor.hp.max_hp
                }
                Some(Data::StatusAbnormality(data)) => {
                    actor.hp.current_hp > 0.0
                        && (data.status_abnormality_id == StatusAbnormalityID::Coma
                            || !status_abnormality::contains(actor, data.status_abnormality_id))
                }
                _ => actor.hp.current_hp > 0.0,
            }
        })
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
        use AdditionalEffect::*;
        let (friends, enemies) = match side {
            Side::Ally => (&self.roster.allies, &self.roster.enemies),
            Side::Enemy => (&self.roster.enemies, &self.roster.allies),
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
            || additional.iter().any(|effect| match effect {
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
                let buffs = &mut actor.buff_debuff_effect;
                // Each affected correction increases by the base magnitude × Skill power.
                let bonus = magnitude * skill_power;
                let attack = buffs.attack_buff + bonus;
                let defense = buffs.defense_buff + bonus;
                if !attack.is_finite() || !defense.is_finite() || bonus < 0.0 {
                    return Err(Error::InvalidValue("Quest Skill buff magnitude"));
                }
                if matches!(stat, Stats::Attack | Stats::AttackAndDefense) {
                    buffs.attack_buff = attack;
                }
                if matches!(stat, Stats::Defense | Stats::AttackAndDefense) {
                    buffs.defense_buff = defense;
                }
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
