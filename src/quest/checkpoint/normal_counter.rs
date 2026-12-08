use super::{
    NormalAction, RestoredWave, normal_cover::Cover, normal_evasion,
    skill_reactions::roll_skill_reaction,
};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, damage, model::AbilityEffectID};

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct SecondaryHitResult {
    pub attacker_instance: u32,
    pub target_instance: u32,
    pub damage: f32,
    pub hp_loss: f32,
    pub remaining_hp: f32,
    pub knocked_out: bool,
    pub formation_slot: u8,
    pub gx: u8,
    pub gy: u8,
    pub side_flag: bool,
    pub options: u32,
}
pub type NormalCounterResult = SecondaryHitResult;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum CounterKind {
    Ordinary,
    Evasion,
}

impl RestoredWave {
    /// Resolves the ordinary counter branch after a hit, evasion or blindness miss.
    pub fn resolve_normal_counter(
        &mut self,
        action: &NormalAction,
        defender_id: u32,
        sources: &Sources,
    ) -> Result<Option<NormalCounterResult>, Error> {
        self.resolve_counter(action, defender_id, CounterKind::Ordinary, sources)
    }

    pub(super) fn resolve_counter(
        &mut self,
        action: &NormalAction,
        defender_id: u32,
        kind: CounterKind,
        sources: &Sources,
    ) -> Result<Option<NormalCounterResult>, Error> {
        let active = self
            .active_normal
            .as_ref()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if active.counter_used
            || active.counter_checked.contains(&(defender_id, kind))
            || matches!(active.cover, Cover::Resolved(Some(_)))
        {
            return Ok(None);
        }
        let counter_side = match action.side {
            Side::Ally => Side::Enemy,
            Side::Enemy => Side::Ally,
        };
        let (attack, _) = self
            .effective_stats(defender_id, counter_side, sources)
            .map_err(|_| Error::InvalidValue("Quest counter attacker stats"))?;
        let (_, defense) = self
            .effective_stats(action.instance_id, action.side, sources)
            .map_err(|_| Error::InvalidValue("Quest counter defender stats"))?;
        let (attackers, defenders) = match action.side {
            Side::Ally => (&mut self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&mut self.roster.enemies, &mut self.roster.allies),
        };
        let attacker = attackers
            .iter_mut()
            .find(|placed| placed.instance_id == action.instance_id)
            .ok_or(Error::InvalidFormation)?;
        let defender = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == defender_id)
            .ok_or(Error::InvalidFormation)?;
        if attacker.battle.actor.hp.current_hp <= 0.0 || defender.battle.actor.hp.current_hp <= 0.0
        {
            return Ok(None);
        }
        let effect = match kind {
            CounterKind::Ordinary => "SELF_COUNTER",
            CounterKind::Evasion => "SELF_EVADE_COUNTER",
        };
        let ordinary = kind == CounterKind::Ordinary;
        if ordinary
            && defender
                .battle
                .skill_reaction_used_effects
                .contains(&AbilityEffectID::Counter)
        {
            return Ok(None);
        }
        let skill_rate = if ordinary {
            defender
                .battle
                .skill_reaction_rate(AbilityEffectID::Counter, sources)?
        } else {
            None
        };
        if skill_rate.is_none()
            && !defender.battle.actor.ability_states.iter().any(|state| {
                sources
                    .abilities
                    .get(&state.ability_id)
                    .is_some_and(|source| {
                        source.effect == effect && source.condition == "ON_ENEMY_ATTACK"
                    })
            })
        {
            return Ok(None);
        }
        let mut random = self.controls.random.clone();
        let skill_counter = skill_rate.is_some_and(|rate| roll_skill_reaction(rate, &mut random));
        let equipped_counter = if skill_counter {
            None
        } else {
            normal_evasion::roll(
                &defender.battle.actor,
                effect,
                "ON_ENEMY_ATTACK",
                sources,
                &mut random,
            )
        };
        let counter = skill_counter || equipped_counter.is_some();
        let disabled = if counter && ordinary {
            normal_evasion::roll(
                &attacker.battle.actor,
                "IGNORE_ENEMY_COUNTER",
                "ON_ATTACK",
                sources,
                &mut random,
            )
        } else {
            None
        };
        let active = self
            .active_normal
            .as_mut()
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if !counter || disabled.is_some() {
            normal_evasion::mark(&mut attacker.battle.actor, disabled);
            active.counter_checked.insert((defender_id, kind));
            self.controls.random = random;
            return Ok(None);
        }
        let damage = damage::secondary(attack, defense, 1.0, 0.0, &mut random)?;
        let mut victim = attacker.battle.actor.clone();
        let before = victim.hp.current_hp;
        let survived = damage >= before
            && super::normal_hit::resolves_lethal_survival(&mut victim, sources, &mut random)?;
        // Counter HP loss = min(HP, damage), or HP − min(HP, 1) on lethal survival.
        if survived {
            victim.hp.current_hp = before.min(1.0);
        } else {
            victim.hp.damage(damage);
        }
        let remaining_hp = victim.hp.current_hp;
        let hp_loss = before - remaining_hp;
        let knocked_out = remaining_hp == 0.0;
        if knocked_out && action.side == Side::Enemy {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                &self.metadata,
                self.wave_index,
                action.instance_id,
                &mut random,
            )?;
        }
        if knocked_out {
            self.queues
                .remove_incapacitated(action.instance_id, &mut random)?;
            self.reserved_skills.remove(&action.instance_id);
            self.controls.panels = *self.queues.panels();
            attacker.battle.timing.enabled = false;
        }
        attacker.battle.actor = victim;
        normal_evasion::mark(&mut defender.battle.actor, equipped_counter);
        if ordinary {
            defender
                .battle
                .skill_reaction_used_effects
                .insert(AbilityEffectID::Counter);
        }
        active.counter_used = true;
        active.counter_knocked_out_attacker = knocked_out;
        self.controls.random = random;
        let formation_slot = attacker.formation_slot;
        let (gx, gy) = crate::presentation::geometry::formation_grid(
            game_logic::formation::Position::new(formation_slot)?,
        );
        if knocked_out {
            self.record_ally_ko(action.instance_id, action.side);
            self.evaluate_knockout_abilities(action.instance_id, action.side);
        }
        Ok(Some(NormalCounterResult {
            attacker_instance: defender_id,
            target_instance: action.instance_id,
            damage: if survived {
                hp_loss.trunc()
            } else {
                damage.trunc()
            },
            hp_loss,
            remaining_hp,
            knocked_out,
            formation_slot,
            gx,
            gy,
            side_flag: action.side == Side::Ally,
            options: 0,
        }))
    }
}
