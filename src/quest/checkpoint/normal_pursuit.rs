use super::{NormalAction, RestoredWave, SecondaryHitResult, normal_evasion};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, damage, pseudorandom::shuffle};

impl RestoredWave {
    pub(super) fn resolve_normal_pursuit(
        &mut self,
        action: &NormalAction,
        original_id: u32,
        recipient_id: u32,
        sources: &Sources,
    ) -> Result<Option<SecondaryHitResult>, Error> {
        let active = self
            .active_normal
            .as_mut()
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if !active.pursuit_checked.insert(original_id) {
            return Ok(None);
        }
        let roster = match action.side {
            Side::Ally => &self.roster.allies,
            Side::Enemy => &self.roster.enemies,
        };
        let mut candidates: Vec<_> = roster
            .iter()
            .filter(|holder| {
                holder.instance_id != action.instance_id
                    && holder.battle.actor.hp.current_hp > 0.0
                    && holder.battle.actor.ability_states.iter().any(|state| {
                        state.activation_count < u32::MAX
                            && sources
                                .abilities
                                .get(&state.ability_id)
                                .is_some_and(|source| {
                                    source.effect == "FOLLOW_UP_ATTACK"
                                        && source.condition == "ON_ALLY_ATTACK"
                                })
                    })
            })
            .collect();
        candidates.sort_by_key(|holder| holder.formation_slot);
        let mut random = self.controls.random.clone();
        shuffle(&mut candidates, &mut random);
        let Some(holder) = candidates.first() else {
            return Ok(None);
        };
        let Some(slot) = normal_evasion::roll(
            &holder.battle.actor,
            "FOLLOW_UP_ATTACK",
            "ON_ALLY_ATTACK",
            sources,
            &mut random,
        ) else {
            self.controls.random = random;
            return Ok(None);
        };
        let attacker_id = holder.instance_id;
        let side = match action.side {
            Side::Ally => Side::Enemy,
            Side::Enemy => Side::Ally,
        };
        let (attack, _) = self
            .effective_stats(attacker_id, action.side, sources)
            .map_err(|_| Error::InvalidValue("Quest pursuit attacker stats"))?;
        let (_, defense) = self
            .effective_stats(original_id, side, sources)
            .map_err(|_| Error::InvalidValue("Quest pursuit defender stats"))?;
        let damage = damage::secondary(attack, defense, 1.0, 0.0, &mut random)?;
        let (allies, defenders) = match action.side {
            Side::Ally => (&mut self.roster.allies, &mut self.roster.enemies),
            Side::Enemy => (&mut self.roster.enemies, &mut self.roster.allies),
        };
        let holder = allies
            .iter_mut()
            .find(|placed| placed.instance_id == attacker_id)
            .ok_or(Error::InvalidFormation)?;
        let recipient = defenders
            .iter_mut()
            .find(|placed| placed.instance_id == recipient_id)
            .ok_or(Error::InvalidFormation)?;
        let mut victim = recipient.battle.actor.clone();
        let previous_hp = victim.hp.current_hp;
        let survived = previous_hp > 0.0
            && damage >= previous_hp
            && super::normal_hit::resolves_lethal_survival(&mut victim, sources, &mut random)?;
        // Pursuit HP loss = min(current HP, damage), or HP − min(HP, 1) on lethal survival.
        if survived {
            victim.hp.current_hp = previous_hp.min(1.0);
        } else {
            victim.hp.damage(damage);
        }
        let remaining_hp = victim.hp.current_hp;
        let hp_loss = previous_hp - remaining_hp;
        let knocked_out = previous_hp > 0.0 && remaining_hp == 0.0;
        let covered = self.active_normal.as_ref().is_some_and(|active| {
            matches!(active.cover, super::normal_cover::Cover::Resolved(Some(_)))
        });
        let immediate_knockout = knocked_out && !covered;
        if side == Side::Enemy && immediate_knockout {
            super::drop_runtime::evaluate_enemy(
                &mut self.drops,
                &self.plans,
                &self.metadata,
                self.wave_index,
                recipient_id,
                &mut random,
            )?;
        }
        if immediate_knockout {
            self.queues
                .remove_incapacitated(recipient_id, &mut random)?;
            self.reserved_skills.remove(&recipient_id);
            self.controls.panels = *self.queues.panels();
        }
        if knocked_out {
            recipient.battle.timing.enabled = false;
        }
        recipient.battle.actor = victim;
        normal_evasion::mark(&mut holder.battle.actor, Some(slot));
        self.controls.random = random;
        if immediate_knockout {
            self.record_ally_ko(recipient_id, side);
            self.evaluate_knockout_abilities(recipient_id, side);
        } else if knocked_out && let Some(active) = &mut self.active_normal {
            active.cover_knocked_out = true;
        }
        Ok(Some(SecondaryHitResult {
            attacker_instance: attacker_id,
            target_instance: recipient_id,
            damage: if survived {
                hp_loss.trunc()
            } else {
                damage.trunc()
            },
            hp_loss,
            remaining_hp,
            knocked_out: immediate_knockout,
        }))
    }
}
