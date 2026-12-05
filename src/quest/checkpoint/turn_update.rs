use super::RestoredWave;
use crate::quest::runtime::{order, status};
use game_logic::Error;

pub struct PendingTurnReaction {
    pub instance_id: u32,
    pub woke: bool,
    pub poison_damage: f32,
}

impl RestoredWave {
    /// Starts a normal turn update, or forced elapsed turn if there is no acting instance.
    /// The caller resolves the returned reactions before committing the global turn.
    pub fn begin_turn_update(
        &mut self,
        acted: Option<u32>,
    ) -> Result<Vec<PendingTurnReaction>, Error> {
        let mut allies: Vec<_> = self.roster.allies.iter_mut().collect();
        let mut enemies: Vec<_> = self.roster.enemies.iter_mut().collect();
        allies.sort_by_key(|actor| actor.formation_slot);
        enemies.sort_by_key(|actor| actor.formation_slot);
        let mut roster: Vec<_> = allies.into_iter().chain(enemies).collect();
        let mut actors: Vec<_> = roster
            .iter()
            .map(|placed| placed.battle.actor.clone())
            .collect();
        let mut random = self.controls.random.clone();
        let rewait = if let Some(instance) = acted {
            let index = roster
                .iter()
                .position(|placed| placed.instance_id == instance)
                .ok_or(Error::InvalidFormation)?;
            if actors[index].hp.current_hp > 0.0 {
                let living = actors
                    .iter()
                    .filter(|actor| actor.hp.current_hp > 0.0)
                    .count();
                let mut timing = roster[index].battle.timing.clone();
                let wait = order::rewait(
                    timing.speed_current,
                    living,
                    actors[index].attack,
                    &mut random,
                )?;
                timing.set(wait)?;
                timing.enabled = true;
                Some((index, timing))
            } else {
                None
            }
        } else {
            None
        };
        let updates = status::update_turn(&mut actors, &mut random)?;
        let counts = updates
            .iter()
            .map(|update| {
                roster[update.actor]
                    .battle
                    .individual_turn_count
                    .checked_add(1)
                    .ok_or(Error::ArithmeticOverflow)
            })
            .collect::<Result<Vec<_>, _>>()?;
        if let Some((index, timing)) = rewait {
            roster[index].battle.timing = timing;
        }
        for (placed, actor) in roster.iter_mut().zip(actors) {
            placed.battle.actor = actor;
        }
        let mut reactions = Vec::new();
        for (update, count) in updates.into_iter().zip(counts) {
            let placed = &mut roster[update.actor];
            placed.battle.individual_turn_count = count;
            if !update.released {
                // Only completed regular updates without a natural release consume one turn.
                placed.battle.temporary_skills.retain_mut(|effect| {
                    effect.remaining_turns = effect.remaining_turns.saturating_sub(1);
                    effect.remaining_turns != 0
                });
            }
            if update.woke || update.poison_damage > 0.0 {
                reactions.push(PendingTurnReaction {
                    instance_id: placed.instance_id,
                    woke: update.woke,
                    poison_damage: update.poison_damage,
                });
            }
        }
        self.controls.random = random;
        Ok(reactions)
    }
}
