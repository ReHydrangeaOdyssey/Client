use super::{RestoredWave, SkillReservation};
use crate::{
    assets::{
        game_assets::Sources,
        master_source::{BattleValues, QuestMainComponent},
    },
    quest::runtime::queue::Side,
};
use game_logic::{Error, model::SkillMasterDataEffectData};

struct SupportSkill {
    main: QuestMainComponent,
    values: BattleValues,
    power: f32,
}

impl RestoredWave {
    fn support_skill(
        &self,
        instance: u32,
        skill_id: u32,
        sources: &Sources,
    ) -> Option<SupportSkill> {
        let skill = sources.skills.get(&skill_id)?;
        let main = skill.quest_main_component(0.0).ok()?;
        if !matches!(
            main.component.effect.effect_data,
            Some(
                SkillMasterDataEffectData::StatCorrection(_)
                    | SkillMasterDataEffectData::Heal(_)
                    | SkillMasterDataEffectData::StatusAbnormality(_)
            )
        ) {
            return None;
        }
        let actor = self
            .roster
            .allies
            .iter()
            .find(|placed| placed.instance_id == instance)?;
        let formation_id =
            u32::try_from(self.checkpoint_basis["party_snapshot"]["formation_id"].as_u64()?)
                .ok()?;
        let correction = sources
            .formations
            .get(&formation_id)?
            .quest_correction(actor.formation_slot, actor.battle.actor.attribute as u8)
            .ok()?;
        Some(SupportSkill {
            main,
            values: skill.battle_values().ok()?,
            power: correction.skill_effect_value(1.0).ok()?,
        })
    }

    fn eligible_support_skill(&self, instance: u32, skill: u32, sources: &Sources) -> bool {
        self.support_skill(instance, skill, sources)
            .is_some_and(|plan| {
                self.can_activate_skill(
                    instance,
                    Side::Ally,
                    &plan.main,
                    |_| true,
                    &plan.values.sub_effects,
                )
            })
    }

    pub fn reserve_castable_support_skill(
        &mut self,
        instance: u32,
        sources: &Sources,
    ) -> Result<Option<SkillReservation>, Error> {
        self.reserve_ally_skill(instance, |wave, actor, skill| {
            wave.eligible_support_skill(actor, skill, sources)
        })
    }

    pub fn execute_queued_support_skill(
        &mut self,
        sources: &Sources,
    ) -> Result<Option<(SkillReservation, Vec<u32>)>, Error> {
        let Some(reservation) = self.take_ally_skill(|wave, instance, skill| {
            wave.eligible_support_skill(instance, skill, sources)
        })?
        else {
            return Ok(None);
        };
        let plan = self
            .support_skill(reservation.instance_id, reservation.skill_id, sources)
            .ok_or(Error::InvalidValue("Quest support Skill definition"))?;
        let targets = self.execute_ally_support_skill_with_resistance(
            reservation,
            &plan.main,
            &plan.values.sub_effects,
            plan.power,
            |target, status, random| {
                super::normal_status::resists(&mut target.battle.actor, status, sources, random)
            },
            |_| true,
        )?;
        Ok(Some((reservation, targets)))
    }
}
