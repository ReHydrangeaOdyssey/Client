use super::{AttackSkillHit, RestoredWave, SkillReservation};
use crate::{
    assets::{
        game_assets::Sources,
        master_source::{BattleValues, QuestMainComponent},
    },
    quest::runtime::queue::Side,
};
use game_logic::{Error, model::SkillEffectID};

struct AllySkill {
    main: QuestMainComponent,
    values: BattleValues,
    power: f32,
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct AllySkillResult {
    pub reservation: SkillReservation,
    pub targets: Vec<u32>,
    pub hits: Vec<AttackSkillHit>,
}

impl RestoredWave {
    fn ally_skill(&self, instance: u32, skill_id: u32, sources: &Sources) -> Option<AllySkill> {
        let skill = sources.skills.get(&skill_id)?;
        let main = skill.quest_main_component(0.0).ok()?;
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
        Some(AllySkill {
            main,
            values: skill.battle_values().ok()?,
            power: correction.skill_effect_value(1.0).ok()?,
        })
    }

    fn eligible_ally_skill(&self, instance: u32, skill: u32, sources: &Sources) -> bool {
        self.ally_skill(instance, skill, sources)
            .is_some_and(|plan| {
                let primary_target = plan.main.component.effect.effect_id != SkillEffectID::Attack
                    || self.has_attack_skill_target(instance, Side::Ally, &plan.main.component);
                self.can_activate_skill(
                    instance,
                    Side::Ally,
                    &plan.main,
                    |_| primary_target,
                    &plan.values.sub_effects,
                )
            })
    }

    pub fn reserve_castable_ally_skill(
        &mut self,
        instance: u32,
        sources: &Sources,
    ) -> Result<Option<SkillReservation>, Error> {
        self.reserve_ally_skill_checked(
            instance,
            |wave, actor, skill| wave.eligible_ally_skill(actor, skill, sources),
            |actor, skill| {
                let has_fixed_damage_ability = actor.ability_states.iter().any(|state| {
                    sources
                        .abilities
                        .get(&state.ability_id)
                        .is_some_and(|source| source.effect == "SELF_BUFF_FLAT_SKILL_DAMAGE")
                });
                if has_fixed_damage_ability
                    && sources
                        .skills
                        .get(&skill)
                        .is_some_and(|source| source.main_effect.starts_with("FLAT_"))
                {
                    return Err(Error::InvalidValue(
                        "Quest fixed Skill Ability mapping is unresolved",
                    ));
                }
                Ok(())
            },
        )
    }

    pub fn execute_queued_ally_skill(
        &mut self,
        sources: &Sources,
    ) -> Result<Option<AllySkillResult>, Error> {
        let Some(reservation) = self.take_ally_skill(|wave, instance, skill| {
            wave.eligible_ally_skill(instance, skill, sources)
        })?
        else {
            return Ok(None);
        };
        let plan = self
            .ally_skill(reservation.instance_id, reservation.skill_id, sources)
            .ok_or(Error::InvalidValue("Quest ally Skill definition"))?;
        if plan.main.component.effect.effect_id == SkillEffectID::Attack {
            let hits = self.execute_ally_attack_skill(
                reservation,
                &sources.skills[&reservation.skill_id],
                plan.power,
                1.0,
                sources,
            )?;
            let targets = hits.iter().map(|hit| hit.target_instance).collect();
            return Ok(Some(AllySkillResult {
                reservation,
                targets,
                hits,
            }));
        }
        let targets = self.execute_ally_support_skill(
            reservation,
            &plan.main,
            &plan.values.sub_effects,
            plan.power,
            |_, _, _| false,
            |_| true,
        )?;
        Ok(Some(AllySkillResult {
            reservation,
            targets,
            hits: Vec::new(),
        }))
    }
}
