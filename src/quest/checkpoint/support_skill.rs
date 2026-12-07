use super::{
    AttackSkillHit, NormalAction, RestoredWave, SkillReservation,
    wave_actions::select_castable_skill,
};
use crate::{
    assets::{
        game_assets::Sources,
        master_source::{BattleValues, QuestMainComponent},
        skill_code::MainEffect,
    },
    quest::runtime::{Panel, queue::Side},
};
use game_logic::{Error, model::SkillEffectID};

fn validate_ally_skill(
    actor: &game_logic::model::CharacterBattle,
    skill: u32,
    sources: &Sources,
) -> Result<(), Error> {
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
}

struct SkillPlan {
    main: Option<QuestMainComponent>,
    values: BattleValues,
    power: f32,
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct AllySkillResult {
    pub reservation: SkillReservation,
    pub targets: Vec<u32>,
    pub hits: Vec<AttackSkillHit>,
    pub support_updates: Vec<SupportSkillUpdate>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct SupportSkillUpdate {
    pub instance_id: u32,
    pub previous_hp: f32,
    pub hp: f32,
    pub statuses: Vec<u8>,
}

#[derive(PartialEq)]
struct SupportDisplayState {
    instance_id: u32,
    hp: f32,
    statuses: Vec<u8>,
}

impl RestoredWave {
    fn support_display_state(&self) -> Vec<SupportDisplayState> {
        self.roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .map(|placed| {
                let actor = &placed.battle.actor;
                SupportDisplayState {
                    instance_id: placed.instance_id,
                    hp: actor.hp.current_hp,
                    statuses: actor
                        .status_abnormalities
                        .iter()
                        .map(|status| status.status_id as u8)
                        .collect(),
                }
            })
            .collect()
    }

    fn support_display_changes(
        &self,
        previous: Vec<SupportDisplayState>,
    ) -> Vec<SupportSkillUpdate> {
        previous
            .into_iter()
            .zip(self.support_display_state())
            .filter_map(|(before, after)| {
                (before != after).then_some(SupportSkillUpdate {
                    instance_id: after.instance_id,
                    previous_hp: before.hp,
                    hp: after.hp,
                    statuses: after.statuses,
                })
            })
            .collect()
    }
    fn skill_plan(
        &self,
        instance: u32,
        side: Side,
        skill_id: u32,
        sources: &Sources,
    ) -> Option<SkillPlan> {
        let skill = sources.skills.get(&skill_id)?;
        let values = skill.battle_values().ok()?;
        let main = if values.main == MainEffect::NextNormalAttackDamage {
            None
        } else {
            Some(skill.quest_main_component(0.0).ok()?)
        };
        if side == Side::Enemy {
            return Some(SkillPlan {
                main,
                values,
                power: 1.0,
            });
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
        Some(SkillPlan {
            main,
            values,
            power: correction.skill_effect_value(1.0).ok()?,
        })
    }

    fn eligible_skill(&self, instance: u32, side: Side, skill: u32, sources: &Sources) -> bool {
        self.skill_plan(instance, side, skill, sources)
            .is_some_and(|plan| {
                let Some(main) = &plan.main else {
                    let roster = match side {
                        Side::Ally => &self.roster.allies,
                        Side::Enemy => &self.roster.enemies,
                    };
                    let Some(actor) = roster.iter().find(|placed| placed.instance_id == instance)
                    else {
                        return false;
                    };
                    let battle = &actor.battle;
                    let first_cast = std::iter::once(&battle.actor.skill_state)
                        .chain(battle.actor.uf_skill_state.iter())
                        .any(|slot| slot.skill_id == skill && slot.activation_count == 0);
                    return first_cast
                        && (!battle
                            .next_normal_attack
                            .iter()
                            .any(|effect| effect.source_skill_id == skill)
                            || self.has_additional_skill_target(
                                instance,
                                side,
                                &plan.values.sub_effects,
                            ));
                };
                let primary_target = main.component.effect.effect_id != SkillEffectID::Attack
                    || self.has_attack_skill_target(instance, side, &main.component);
                self.can_activate_skill(
                    instance,
                    side,
                    main,
                    |_| primary_target,
                    &plan.values.sub_effects,
                )
            })
    }

    /// Checks the current enemy action after its gauge-up panel has been applied.
    pub fn select_enemy_action_skill(
        &self,
        action: &NormalAction,
        sources: &Sources,
    ) -> Result<Option<SkillReservation>, Error> {
        let active = self
            .active_normal
            .as_ref()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if action.side != Side::Enemy
            || action.panel != Panel::SkillGaugeUp
            || active.targets.is_some()
            || active.hit_started
            || active.replaced_by_skill
        {
            return Ok(None);
        }
        let enemy = self
            .roster
            .enemies
            .iter()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        Ok(select_castable_skill(
            action.instance_id,
            &enemy.battle.actor,
            enemy.battle.skill_gauge,
            |skill| self.eligible_skill(action.instance_id, Side::Enemy, skill, sources),
        ))
    }

    pub fn reserve_castable_ally_skill(
        &mut self,
        instance: u32,
        sources: &Sources,
    ) -> Result<Option<SkillReservation>, Error> {
        self.reserve_ally_skill_checked(
            instance,
            |wave, actor, skill| wave.eligible_skill(actor, Side::Ally, skill, sources),
            |actor, skill| validate_ally_skill(actor, skill, sources),
        )
    }

    pub(super) fn preview_ally_skill(
        &self,
        placed: &super::PlacedCombatant,
        sources: &Sources,
    ) -> Option<SkillReservation> {
        let id = placed.instance_id;
        if self.reserved_skills.contains_key(&id)
            || self
                .active_skill
                .is_some_and(|active| active.instance_id == id)
        {
            return None;
        }
        let battle = &placed.battle;
        select_castable_skill(id, &battle.actor, battle.skill_gauge, |skill| {
            self.eligible_skill(id, Side::Ally, skill, sources)
        })
        .filter(|choice| validate_ally_skill(&battle.actor, choice.skill_id, sources).is_ok())
    }

    pub fn execute_queued_ally_skill(
        &mut self,
        sources: &Sources,
    ) -> Result<Option<AllySkillResult>, Error> {
        let Some(reservation) = self.take_ally_skill(|wave, instance, skill| {
            wave.eligible_skill(instance, Side::Ally, skill, sources)
        })?
        else {
            return Ok(None);
        };
        let result = self.execute_action_skill(reservation, Side::Ally, sources)?;
        self.active_skill = None;
        self.queues.finish_skill();
        Ok(Some(result))
    }

    pub fn execute_enemy_action_skill(
        &mut self,
        action: &NormalAction,
        sources: &Sources,
    ) -> Result<Option<AllySkillResult>, Error> {
        let Some(reservation) = self.select_enemy_action_skill(action, sources)? else {
            return Ok(None);
        };
        let active = self
            .active_normal
            .as_mut()
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        let battle = &mut self
            .roster
            .enemies
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?
            .battle;
        let slot = if reservation.uf {
            battle
                .actor
                .uf_skill_state
                .as_mut()
                .ok_or(Error::InvalidValue("Quest UF slot"))?
        } else {
            &mut battle.actor.skill_state
        };
        slot.activation_count = slot
            .activation_count
            .checked_add(1)
            .ok_or(Error::ArithmeticOverflow)?;
        battle.skill_gauge =
            crate::quest::runtime::gauge::consume(battle.skill_gauge, reservation.uf);
        active.replaced_by_skill = true;
        self.execute_action_skill(reservation, Side::Enemy, sources)
            .map(Some)
    }

    fn execute_action_skill(
        &mut self,
        reservation: SkillReservation,
        side: Side,
        sources: &Sources,
    ) -> Result<AllySkillResult, Error> {
        let caster = (reservation.instance_id, side);
        let plan = self
            .skill_plan(reservation.instance_id, side, reservation.skill_id, sources)
            .ok_or(Error::InvalidValue("Quest Skill definition"))?;
        let Some(main) = &plan.main else {
            let previous = self.support_display_state();
            let affected = self.apply_primary_special(
                reservation.instance_id,
                side,
                &sources.skills[&reservation.skill_id],
                plan.power,
            )?;
            for effect in &plan.values.sub_effects {
                self.apply_post_skill_effect(reservation.instance_id, side, effect, plan.power)?;
            }
            return Ok(AllySkillResult {
                reservation,
                targets: affected
                    .then_some(reservation.instance_id)
                    .into_iter()
                    .collect(),
                hits: Vec::new(),
                support_updates: self.support_display_changes(previous),
            });
        };
        if main.component.effect.effect_id == SkillEffectID::Attack {
            let hits = self.execute_attack_skill(
                caster,
                &sources.skills[&reservation.skill_id],
                plan.power,
                1.0,
                sources,
            )?;
            let targets = hits.iter().map(|hit| hit.target_instance).collect();
            return Ok(AllySkillResult {
                reservation,
                targets,
                hits,
                support_updates: Vec::new(),
            });
        }
        let previous = self.support_display_state();
        let targets = self.execute_support_skill(
            caster,
            main,
            &plan.values.sub_effects,
            plan.power,
            |_, _, _| false,
            |_| true,
        )?;
        Ok(AllySkillResult {
            reservation,
            targets,
            hits: Vec::new(),
            support_updates: self.support_display_changes(previous),
        })
    }
}
