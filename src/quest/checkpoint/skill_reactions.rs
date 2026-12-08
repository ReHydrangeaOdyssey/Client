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
