use super::{RestoredWave, SkillReservation, SkillTargetCell};
use crate::{
    assets::{
        ability_source::Magnitude,
        game_assets::Sources,
        master_source::{AdditionalEffect, SkillSource, attribute},
        skill_code::{AttackModifier, MainEffect},
        skill_quest_logic::CalculationInput,
    },
    quest::runtime::queue::Side,
};
use game_logic::{
    Error, damage,
    formation::Position,
    model::{CharacterAttribute, SkillTargetRange},
    pseudorandom::Random,
};

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct AttackSkillHit {
    pub target_instance: u32,
    pub formation_slot: u8,
    pub damage: f32,
    pub hp_loss: f32,
    pub remaining_hp: f32,
    pub knocked_out: bool,
    pub options: u32,
    pub timing: SkillHitTiming,
}

#[derive(Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHitTiming {
    timing_gate: u8,
    range: &'static str,
    gx: u8,
    gy: u8,
    representative_gx: u8,
    representative_gy: u8,
    side_flag: bool,
    record_index: usize,
    hit_group_index: u32,
    repeat_count: u32,
}

impl SkillHitTiming {
    fn new(
        hit: Position,
        representative: Position,
        side: Side,
        range: SkillTargetRange,
        index: usize,
        (hit_group_index, repeat_count): (u32, u32),
    ) -> Self {
        let random = range == SkillTargetRange::Random;
        let (gx, gy) = crate::presentation::geometry::formation_grid(hit);
        let (representative_gx, representative_gy) =
            crate::presentation::geometry::formation_grid(representative);
        Self {
            timing_gate: u8::from(random),
            range: match range {
                SkillTargetRange::HorizontalRow => "horizontal_row",
                SkillTargetRange::VerticalColumn => "vertical_column",
                SkillTargetRange::CrossShape => "cross_shape",
                SkillTargetRange::XShape => "x_shape",
                _ => "other",
            },
            gx,
            gy,
            representative_gx,
            representative_gy,
            side_flag: side == Side::Ally,
            record_index: index,
            hit_group_index,
            repeat_count,
        }
    }
}

struct AttackDamage {
    value: f32,
    modifier: AttackModifier,
    fixed: bool,
    fixed_increase: f32,
    double_probability: Option<f32>,
}

impl AttackDamage {
    fn amount(
        &self,
        stats: Option<(f32, f32)>,
        weapon: CharacterAttribute,
        index: usize,
        random: &mut Random,
    ) -> Result<f32, Error> {
        let base = if self.fixed {
            // Fixed base = Formation-adjusted value × fixed Skill Ability multiplier.
            damage::fixed(self.value, self.fixed_increase, 0, 0.0)?
        } else {
            let (attack, defense) = stats.ok_or(Error::InvalidValue("Quest Skill RATE stats"))?;
            const DEF_COEFFICIENT: f32 = f32::from_bits(0x3eaa_aaab);
            // RATE base = MinimumAdjust((ATK − DEF × DEF_COEFFICIENT) × R) × Skill × affinity × ramp.
            let adjusted = damage::minimum_adjust(
                (attack - defense * DEF_COEFFICIENT) * damage::multiplier(random)?,
                random,
            )?;
            let (affinity, ramp) = match self.modifier {
                AttackModifier::IncreasingDamage => (1.0, 1.0 + 0.1 * index as f32),
                AttackModifier::WeaponAffinity { advantage, .. }
                    if attribute(advantage) == weapon =>
                {
                    (1.5, 1.0)
                }
                AttackModifier::WeaponAffinity { disadvantage, .. }
                    if attribute(disadvantage) == weapon =>
                {
                    (0.5, 1.0)
                }
                _ => (1.0, 1.0),
            };
            adjusted * self.value * affinity * ramp
        };
        // Final damage = base × the per-hit DAMAGE_X2 result, capped for RATE only.
        let amount = if self
            .double_probability
            .is_some_and(|rate| random.probability(rate))
        {
            base * 2.0
        } else {
            base
        };
        if self.fixed {
            Ok(amount)
        } else {
            Ok(amount.min(damage::MAX_DAMAGE))
        }
    }
}

impl RestoredWave {
    fn fixed_skill_ability(
        &mut self,
        caster: u32,
        side: Side,
        sources: &Sources,
    ) -> Result<f32, Error> {
        let roster = match side {
            Side::Ally => &mut self.roster.allies,
            Side::Enemy => &mut self.roster.enemies,
        };
        let actor = &mut roster
            .iter_mut()
            .find(|placed| placed.instance_id == caster)
            .ok_or(Error::InvalidFormation)?
            .battle
            .actor;
        for state in &mut actor.ability_states {
            let Some(source) = sources.abilities.get(&state.ability_id) else {
                continue;
            };
            if state.activated_this_turn
                || source.effect != "SELF_BUFF_FLAT_SKILL_DAMAGE"
                || source.condition != "ALWAYS"
            {
                continue;
            }
            let Some(values) = source.battle_values() else {
                continue;
            };
            if state.activation_count < values.max_activations
                && let Some(Magnitude::FixedSkillDamageMultiplier(multiplier)) = values.magnitude
            {
                state.activated_this_turn = true;
                state.activation_count += 1;
                return Ok(multiplier);
            }
        }
        Ok(1.0)
    }

    pub fn execute_ally_attack_skill(
        &mut self,
        reservation: SkillReservation,
        skill: &SkillSource,
        skill_power: f32,
        sources: &Sources,
    ) -> Result<Vec<AttackSkillHit>, Error> {
        if self.active_skill != Some(reservation) || skill.id != reservation.skill_id {
            return Err(Error::InvalidValue("Quest active attack Skill mismatch"));
        }
        let hits = self.execute_attack_skill(
            (reservation.instance_id, Side::Ally),
            skill,
            skill_power,
            sources,
        )?;
        self.active_skill = None;
        self.queues.finish_skill();
        Ok(hits)
    }

    pub(super) fn execute_attack_skill(
        &mut self,
        (caster, side): (u32, Side),
        skill: &SkillSource,
        skill_power: f32,
        sources: &Sources,
    ) -> Result<Vec<AttackSkillHit>, Error> {
        if !skill_power.is_finite() || skill_power < 0.0 {
            return Err(Error::InvalidValue("Quest attack Skill modifiers"));
        }
        let values = skill
            .battle_values()
            .map_err(|_| Error::InvalidValue("Quest attack Skill values"))?;
        let MainEffect::Attack(code) = values.main else {
            return Err(Error::InvalidValue("Quest attack Skill"));
        };
        let component = skill
            .quest_attack_component(0.0)
            .map_err(|_| Error::InvalidValue("Quest attack Skill component"))?;
        let allow_fixed_increase = if code.fixed_damage {
            match sources.skill_quest_logic.get(&skill.id) {
                Some(CalculationInput::FixedDamageAbility(enabled)) => *enabled,
                _ => {
                    return Err(Error::InvalidValue(
                        "Quest fixed Skill Ability mapping is unresolved",
                    ));
                }
            }
        } else {
            false
        };
        let fixed_increase =
            if allow_fixed_increase && self.has_attack_skill_target(caster, side, &component) {
                self.fixed_skill_ability(caster, side, sources)?
            } else {
                1.0
            };
        // Formation scales the authored Skill value by (1 + signed SkillPower correction).
        let plan = AttackDamage {
            value: component.effect.correction_value * skill_power,
            modifier: code.modifier,
            fixed: code.fixed_damage,
            fixed_increase,
            double_probability: values.sub_effects.iter().find_map(|effect| match effect {
                AdditionalEffect::DoubleDamagePerHit { probability } => Some(*probability),
                _ => None,
            }),
        };
        let target_side = match side {
            Side::Ally => Side::Enemy,
            Side::Enemy => Side::Ally,
        };
        let attack = if plan.fixed {
            None
        } else {
            let (attack, _) = self
                .effective_stats(caster, side, sources)
                .map_err(|_| Error::InvalidValue("Quest Skill attacker stats"))?;
            Some(attack)
        };
        let mut targets = self.prepare_attack_skill_targets(caster, side, &component)?;
        let random = component.effect.target_range == SkillTargetRange::Random;
        let repeat_count = if random {
            targets.random_hits_remaining()
        } else {
            1
        };
        let mut hits = Vec::new();
        while let Some(target) = targets.next_target(&mut self.controls.random) {
            // Zero-based repetition = confirmed count − remaining attempts − 1.
            let hit_group_index = if random {
                repeat_count - targets.random_hits_remaining() - 1
            } else {
                0
            };
            let stats = if let Some(attack) = attack {
                let (_, defense) = self
                    .effective_stats(target.instance_id, target_side, sources)
                    .map_err(|_| Error::InvalidValue("Quest Skill defender stats"))?;
                Some((attack, defense))
            } else {
                None
            };
            let defenders = match target_side {
                Side::Ally => &self.roster.allies,
                Side::Enemy => &self.roster.enemies,
            };
            let defender = defenders
                .iter()
                .find(|placed| placed.instance_id == target.instance_id)
                .ok_or(Error::InvalidFormation)?;
            let timing = SkillHitTiming::new(
                target.position,
                Position::new(defender.formation_slot)?,
                target_side,
                component.effect.target_range,
                hits.len(),
                (hit_group_index, repeat_count),
            );
            let amount = plan.amount(
                stats,
                defender.battle.actor.attribute,
                hits.len(),
                &mut self.controls.random,
            )?;
            hits.push(self.apply_attack_skill_damage(
                target,
                target_side,
                amount,
                timing,
                sources,
            )?);
        }
        for effect in values
            .sub_effects
            .iter()
            .filter(|effect| !matches!(effect, AdditionalEffect::DoubleDamagePerHit { .. }))
        {
            self.apply_post_skill_effect(caster, side, effect, skill_power)?;
        }
        Ok(hits)
    }

    fn apply_attack_skill_damage(
        &mut self,
        cell: SkillTargetCell,
        side: Side,
        amount: f32,
        timing: SkillHitTiming,
        sources: &Sources,
    ) -> Result<AttackSkillHit, Error> {
        let defenders = match side {
            Side::Ally => &mut self.roster.allies,
            Side::Enemy => &mut self.roster.enemies,
        };
        let target = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == cell.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let mut actor = target.battle.actor.clone();
        let before = actor.hp.current_hp;
        let survived = before > 0.0
            && amount >= before
            && super::normal_hit::resolves_lethal_survival(
                &mut actor,
                sources,
                &mut self.controls.random,
            )?;
        // A lethal-survival hit sets HP to min(previous HP, 1); other hits subtract at most current HP.
        if survived {
            actor.hp.current_hp = before.min(1.0);
        } else {
            actor.hp.damage(amount);
        }
        let remaining_hp = actor.hp.current_hp;
        let hp_loss = before - remaining_hp;
        let knocked_out = before > 0.0 && remaining_hp == 0.0;
        if knocked_out && side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                &self.metadata,
                self.wave_index,
                cell.instance_id,
                &mut self.controls.random,
            )?;
        }
        if knocked_out {
            self.queues
                .remove_incapacitated(cell.instance_id, &mut self.controls.random)?;
            self.reserved_skills.remove(&cell.instance_id);
            self.controls.panels = *self.queues.panels();
            target.battle.timing.enabled = false;
        }
        target.battle.actor = actor;
        if knocked_out {
            self.record_ally_ko(cell.instance_id, side);
            self.evaluate_knockout_abilities(cell.instance_id, side);
        }
        Ok(AttackSkillHit {
            target_instance: cell.instance_id,
            formation_slot: cell.position.value(),
            damage: if survived {
                hp_loss.trunc()
            } else {
                amount.trunc()
            },
            hp_loss,
            remaining_hp,
            knocked_out,
            options: if timing.timing_gate == 0 {
                crate::quest::hit_options::BYPASS_DAMAGE_LOCK
            } else {
                0
            },
            timing,
        })
    }
}
