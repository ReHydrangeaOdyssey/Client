use super::{NormalAction, RestoredWave};
use crate::{assets::game_assets::Sources, quest::runtime::queue::Side};
use game_logic::{Error, pseudorandom::shuffle};

#[derive(Clone, Copy, Default)]
pub(super) enum Cover {
    #[default]
    Unchecked,
    Resolved(Option<u32>),
}

impl RestoredWave {
    /// Resolves Cover once from the normal attack's selected cells, in Formation candidate order.
    pub fn resolve_normal_cover(
        &mut self,
        action: &NormalAction,
        targets: &[(u8, u32)],
        sources: &Sources,
    ) -> Result<Option<u32>, Error> {
        let active = self
            .active_normal
            .as_mut()
            .filter(|active| active.instance_id == action.instance_id)
            .ok_or(Error::InvalidValue("active Quest normal action"))?;
        if let Cover::Resolved(cover) = active.cover {
            return Ok(cover);
        }
        let defenders = match action.side {
            Side::Ally => &mut self.roster.enemies,
            Side::Enemy => &mut self.roster.allies,
        };
        let mut endangered = Vec::new();
        for &(cell, instance_id) in targets {
            let target = defenders
                .iter()
                .find(|placed| {
                    placed.instance_id == instance_id && placed.occupied_slots.contains(&cell)
                })
                .ok_or(Error::InvalidFormation)?;
            let hp = &target.battle.actor.hp;
            // Pinch threshold: current HP × 4 <= maximum HP, for a living target.
            if hp.current_hp > 0.0
                && hp.current_hp * 4.0 <= hp.max_hp
                && !endangered.contains(&instance_id)
            {
                endangered.push(instance_id);
            }
        }
        let mut candidates = Vec::new();
        for (index, holder) in defenders.iter().enumerate() {
            if holder.battle.actor.hp.current_hp <= 0.0
                || !endangered.iter().any(|&id| id != holder.instance_id)
            {
                continue;
            }
            if let Some((slot, source)) = holder
                .battle
                .actor
                .ability_states
                .iter()
                .enumerate()
                .find_map(|(slot, state)| {
                    let source = sources.abilities.get(&state.ability_id)?;
                    (source.effect == "COVER_FRIEND"
                        && source.condition == "ON_FRIEND_PINCH"
                        && state.activation_count < u32::MAX)
                        .then_some((slot, source))
                })
            {
                candidates.push((index, slot, source));
            }
        }
        candidates.sort_by_key(|&(index, _, _)| defenders[index].formation_slot);
        shuffle(&mut candidates, &mut self.controls.random);
        let cover = candidates.first().and_then(|&(index, slot, source)| {
            let holder = &mut defenders[index];
            let state = &holder.battle.actor.ability_states[slot];
            let probability = source.battle_values()?.probability_if_required?;
            if state.activated_this_turn || !self.controls.random.probability(probability) {
                return None;
            }
            super::normal_evasion::mark(&mut holder.battle.actor, Some(slot));
            Some(holder.instance_id)
        });
        active.cover = Cover::Resolved(cover);
        Ok(cover)
    }
}
