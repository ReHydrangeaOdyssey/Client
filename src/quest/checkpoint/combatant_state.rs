use crate::quest::data::{F32Bits, present_option};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CombatantState {
    hp: F32Bits,
    individual_turn_count: u32,
    remaining_wait_seconds: F32Bits,
    remaining_wait_max_seconds: F32Bits,
    speed_base: u8,
    speed_current: u8,
    order_score: F32Bits,
    act_time_enabled: bool,
    skill_gauge: u16,
    buff_debuff_state: u8,
    buff_debuff_effect: Corrections,
    status_abnormalities: Vec<Status>,
    skill_state: SkillState,
    #[serde(deserialize_with = "present_option")]
    uf_skill_state: Option<SkillState>,
    ability_states: Vec<AbilityState>,
    skill_temporary_effects: Vec<TemporarySkill>,
    skill_next_attack_damage: Vec<NextAttack>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Corrections {
    attack_buff: F32Bits,
    attack_debuff: F32Bits,
    defense_buff: F32Bits,
    defense_debuff: F32Bits,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Status {
    status_id: u8,
    elapsed_turns: u32,
    poison_cycle_turns: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SkillState {
    skill_id: u32,
    activation_count: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AbilityState {
    ability_id: u32,
    activation_count: u32,
    activated_this_turn: bool,
    ally_ko_stack_count: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct TemporarySkill {
    source_skill_id: u32,
    ability_effect_id: u32,
    remaining_turns: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NextAttack {
    source_skill_id: u32,
    damage_multiplier: F32Bits,
}

impl Corrections {
    fn flags(&self) -> Result<u8, &'static str> {
        let [attack_buff, attack_debuff, defense_buff, defense_debuff] = [
            self.attack_buff,
            self.attack_debuff,
            self.defense_buff,
            self.defense_debuff,
        ]
        .map(F32Bits::value);
        if [attack_buff, attack_debuff, defense_buff, defense_debuff]
            .iter()
            .any(|value| *value < 0.0)
        {
            return Err("Invalid saved Quest buff magnitude");
        }
        Ok(u8::from(attack_buff > 0.0 || defense_buff > 0.0)
            | (u8::from(attack_debuff > 0.0 || defense_debuff > 0.0) << 1))
    }
}

impl CombatantState {
    pub fn validate(&self, ally: bool) -> Result<(), &'static str> {
        let wait = self.remaining_wait_seconds.value();
        if self.hp.value() < 0.0
            || wait < 0.0
            || wait > self.remaining_wait_max_seconds.value()
            || self.speed_base > 32
            || self.speed_current > 32
            || (!ally && self.individual_turn_count != 0)
            || self.buff_debuff_effect.flags()? != self.buff_debuff_state
        {
            return Err("Invalid saved Quest combatant stats");
        }
        let mut statuses = BTreeSet::new();
        for status in &self.status_abnormalities {
            if status.status_id > 4
                || status.elapsed_turns == 0
                || !statuses.insert(status.status_id)
                || (status.status_id == 0 && status.poison_cycle_turns >= 12)
                || (status.status_id != 0 && status.poison_cycle_turns != 0)
                || ((1..=3).contains(&status.status_id) && status.elapsed_turns > 24)
            {
                return Err("Invalid saved Quest status state");
            }
        }
        self.validate_usage(ally)?;
        self.validate_skill_effects()
    }

    fn validate_usage(&self, ally: bool) -> Result<(), &'static str> {
        let main = self.skill_state.skill_id;
        let uf = self.uf_skill_state.as_ref().map(|skill| skill.skill_id);
        // Skill gauge cap = 100 × the number of occupied Skill slots.
        let limit = 100 * (u16::from(main != 0) + u16::from(uf.is_some()));
        if (main == 0 && self.skill_state.activation_count != 0)
            || (ally && main == 0 && uf.is_none())
            || uf == Some(0)
            || uf == Some(main)
            || self.skill_gauge > limit
            || self.ability_states.len() != if ally { 2 } else { 0 }
            || self.ability_states.iter().any(|ability| {
                ability.ability_id == 0
                    && (ability.activation_count != 0
                        || ability.activated_this_turn
                        || ability.ally_ko_stack_count != 0)
            })
        {
            return Err("Invalid saved Quest Skill or Ability usage");
        }
        Ok(())
    }

    fn validate_skill_effects(&self) -> Result<(), &'static str> {
        let owns = |id| {
            id != 0
                && (id == self.skill_state.skill_id
                    || self
                        .uf_skill_state
                        .as_ref()
                        .is_some_and(|skill| skill.skill_id == id))
        };
        let mut effects = BTreeSet::new();
        for effect in &self.skill_temporary_effects {
            if !owns(effect.source_skill_id)
                || !matches!(effect.ability_effect_id, 3 | 11 | 12)
                || !(1..=10).contains(&effect.remaining_turns)
                || !effects.insert(effect.ability_effect_id)
            {
                return Err("Invalid saved Quest temporary Skill");
            }
        }
        let mut sources = BTreeSet::new();
        // Maximum individual multiplier = 1 + ((7 - 1) × 0.35) × (1 + 0.5).
        let maximum = 1.0_f32 + (6.0_f32 * 0.35) * 1.5;
        for effect in &self.skill_next_attack_damage {
            if !owns(effect.source_skill_id)
                || !(1.0..=maximum).contains(&effect.damage_multiplier.value())
                || !sources.insert(effect.source_skill_id)
            {
                return Err("Invalid saved Quest next-attack Skill");
            }
        }
        Ok(())
    }
}

pub fn validate_combatant_states(snapshot: &serde_json::Value) -> Result<(), String> {
    for (key, ally) in [("ally_states", true), ("enemy_states", false)] {
        let actors = snapshot[key]
            .as_array()
            .filter(|list| !list.is_empty())
            .ok_or("Missing saved Quest combatants")?;
        for actor in actors {
            let state =
                CombatantState::deserialize(&actor["state"]).map_err(|error| error.to_string())?;
            state.validate(ally)?;
        }
    }
    Ok(())
}
