use super::combatant_state::RestoredCombatant;
use crate::assets::{game_assets::Sources, skill_quest_logic::CalculationInput};
use game_logic::{
    Error,
    model::{AbilityEffectID, StatusAbnormalityID},
    pseudorandom::Random,
    status_abnormality,
};

impl RestoredCombatant {
    pub(super) fn skill_reaction_rate(
        &self,
        effect: AbilityEffectID,
        sources: &Sources,
    ) -> Result<Option<u16>, Error> {
        let actor = &self.actor;
        if actor.hp.current_hp <= 0.0
            || self.skill_reaction_used_effects.contains(&effect)
            || status_abnormality::contains(actor, StatusAbnormalityID::Coma)
            || status_abnormality::contains(actor, StatusAbnormalityID::Silence)
        {
            return Ok(None);
        }
        let Some(temporary) = self.temporary_skills.iter().find(|temporary| {
            temporary.remaining_turns > 0 && temporary.ability_effect_id == effect as u32
        }) else {
            return Ok(None);
        };
        match sources.skill_quest_logic.get(&temporary.source_skill_id) {
            Some(CalculationInput::ReactionRatePermille(rate)) => Ok(Some(*rate)),
            _ => Err(Error::InvalidValue(
                "Quest Skill reaction rate is unavailable",
            )),
        }
    }
}

pub(super) fn roll_skill_reaction(rate: u16, random: &mut Random) -> bool {
    // The ten-thousandths threshold is the authored per-mille rate × 10.
    random.next_bounded(10_000) < u32::from(rate) * 10
}

pub(super) struct ReactionCandidate {
    skill_rate: Option<u16>,
    equipped: Vec<(usize, f32)>,
}

impl ReactionCandidate {
    pub(super) fn for_actor(
        battle: &RestoredCombatant,
        effect: AbilityEffectID,
        sources: &Sources,
    ) -> Result<Option<Self>, Error> {
        if battle.actor.hp.current_hp <= 0.0 || battle.skill_reaction_used_effects.contains(&effect)
        {
            return Ok(None);
        }
        let (name, condition) = match effect {
            AbilityEffectID::DrawAggro => ("SELF_TAKE_ALL_DAMAGE", "ON_ENEMY_ATTACK"),
            AbilityEffectID::Pursuit => ("FOLLOW_UP_ATTACK", "ON_ALLY_ATTACK"),
            _ => return Err(Error::InvalidValue("Invalid Quest reaction effect")),
        };
        let skill_rate = battle.skill_reaction_rate(effect, sources)?;
        let equipped: Vec<_> = battle
            .actor
            .ability_states
            .iter()
            .enumerate()
            .filter_map(|(slot, state)| {
                let source = sources.abilities.get(&state.ability_id)?;
                if state.activated_this_turn
                    || source.effect != name
                    || source.condition != condition
                {
                    return None;
                }
                let values = source.battle_values()?;
                if state.activation_count >= values.max_activations {
                    return None;
                }
                Some((slot, values.probability_if_required?))
            })
            .collect();
        Ok(
            (skill_rate.is_some() || !equipped.is_empty()).then_some(Self {
                skill_rate,
                equipped,
            }),
        )
    }

    pub(super) fn roll(&self, random: &mut Random) -> Option<ReactionOrigin> {
        if self
            .skill_rate
            .is_some_and(|rate| roll_skill_reaction(rate, random))
        {
            return Some(ReactionOrigin::Skill);
        }
        self.equipped
            .iter()
            .find(|(_, probability)| random.probability(*probability))
            .map(|&(slot, _)| ReactionOrigin::Equipped(slot))
    }
}

pub(super) enum ReactionOrigin {
    Skill,
    Equipped(usize),
}

impl ReactionOrigin {
    pub(super) fn mark(self, battle: &mut RestoredCombatant, effect: AbilityEffectID) {
        if let Self::Equipped(slot) = self {
            super::normal_evasion::mark(&mut battle.actor, Some(slot));
        }
        battle.skill_reaction_used_effects.insert(effect);
    }
}
