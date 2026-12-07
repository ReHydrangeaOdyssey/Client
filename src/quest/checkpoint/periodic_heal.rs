use std::collections::BTreeMap;

use super::RestoredWave;
use crate::assets::{ability_source::Magnitude, game_assets::Sources};

#[derive(Clone, Copy)]
pub(super) struct Heal {
    rate: f32,
    probability: f32,
    friend: bool,
}

pub(super) type PeriodicHeals = BTreeMap<u32, Heal>;

#[derive(serde::Serialize)]
pub(super) struct HealEvent {
    source_instance_id: u32,
    target_instance_id: u32,
    ability_id: u32,
    hp_gain: f32,
    hp: f32,
}

pub(super) fn from_sources(sources: &Sources) -> PeriodicHeals {
    sources
        .abilities
        .iter()
        .filter_map(|(&id, source)| {
            if source.condition != "PERIODIC" {
                return None;
            }
            let friend = match source.effect.as_str() {
                "FRIEND_HEAL_HP" => true,
                "SELF_HEAL_HP" => false,
                _ => return None,
            };
            let values = source.battle_values()?;
            let Magnitude::RecoveryRate(rate) = values.magnitude? else {
                return None;
            };
            Some((
                id,
                Heal {
                    rate,
                    probability: values.probability_if_required?,
                    friend,
                },
            ))
        })
        .collect()
}

impl RestoredWave {
    pub(super) fn evaluate_periodic_heals(&mut self) {
        self.turn_heals.clear();
        let allies = &mut self.roster.allies;
        let mut candidates: Vec<_> = allies
            .iter()
            .enumerate()
            .filter(|(_, placed)| {
                placed.battle.actor.hp.current_hp > 0.0
                    && placed.battle.actor.ability_states.iter().any(|state| {
                        !state.activated_this_turn
                            && self.periodic_heals.contains_key(&state.ability_id)
                    })
            })
            .map(|(index, _)| index)
            .collect();
        candidates.sort_by_key(|&index| {
            (
                allies[index].battle.timing.speed_current,
                allies[index].formation_slot,
            )
        });
        // Quest allies have unique Formation cells and enemy definitions have no Ability slots.
        for holder in candidates {
            for slot in 0..allies[holder].battle.actor.ability_states.len() {
                let state = &mut allies[holder].battle.actor.ability_states[slot];
                let Some(heal) = self.periodic_heals.get(&state.ability_id) else {
                    continue;
                };
                if state.activated_this_turn || !self.controls.random.probability(heal.probability)
                {
                    continue;
                }
                state.activation_count = state.activation_count.saturating_add(1);
                state.activated_this_turn = true;
                let ability_id = state.ability_id;
                let target = if heal.friend {
                    allies
                        .iter()
                        .enumerate()
                        .filter(|(_, placed)| placed.battle.actor.hp.current_hp > 0.0)
                        .min_by(|(_, a), (_, b)| {
                            let a_hp = &a.battle.actor.hp;
                            let b_hp = &b.battle.actor.hp;
                            (a_hp.current_hp / a_hp.max_hp)
                                .total_cmp(&(b_hp.current_hp / b_hp.max_hp))
                                .then(a_hp.current_hp.total_cmp(&b_hp.current_hp))
                                .then(a.formation_slot.cmp(&b.formation_slot))
                        })
                        .map_or(holder, |(index, _)| index)
                } else {
                    holder
                };
                let source_instance_id = allies[holder].instance_id;
                let recipient = &mut allies[target];
                let hp = &mut recipient.battle.actor.hp;
                let before = hp.current_hp;
                // Recovery = min(max HP × recovery rate, max HP).
                hp.heal((hp.max_hp * heal.rate).min(hp.max_hp));
                self.turn_heals.push(HealEvent {
                    source_instance_id,
                    target_instance_id: recipient.instance_id,
                    ability_id,
                    // Actual HP gain = clamped HP after recovery − HP before recovery.
                    hp_gain: hp.current_hp - before,
                    hp: hp.current_hp,
                });
            }
        }
    }
}
