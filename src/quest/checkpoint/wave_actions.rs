use super::{AutoMode, RestoredWave};
use crate::quest::runtime::{
    Panel,
    queue::{Candidate, Side},
};
use game_logic::{
    Error,
    model::{CharacterBattle, StatusAbnormalityID},
};

#[derive(Debug, PartialEq)]
pub struct NormalAction {
    pub instance_id: u32,
    pub side: Side,
    pub panel: Panel,
}

pub(super) fn can_act(actor: &CharacterBattle) -> bool {
    actor.hp.current_hp > 0.0
        && !actor
            .status_abnormalities
            .iter()
            .any(|status| status.status_id == StatusAbnormalityID::Coma)
}

impl RestoredWave {
    /// Runs normal action selection after the caller has tried manual Skill registration.
    pub fn register_normal_action(&mut self, manual: Option<u32>) -> Result<Option<u32>, Error> {
        if !self.controls.play_time_enabled {
            return Ok(None);
        }
        let mut candidates = Vec::new();
        for (side, roster) in [
            (Side::Ally, &self.roster.allies),
            (Side::Enemy, &self.roster.enemies),
        ] {
            let start = candidates.len();
            candidates.extend(roster.iter().map(|placed| {
                let battle = &placed.battle;
                let actor = &battle.actor;
                Candidate {
                    instance_id: placed.instance_id,
                    side,
                    slot: placed.formation_slot,
                    ready: battle.timing.enabled && battle.timing.remaining == 0.0,
                    actable: can_act(actor),
                    manually_requested: side == Side::Ally && manual == Some(placed.instance_id),
                    speed_current: battle.timing.speed_current,
                    base_attack: actor.attack,
                }
            }));
            candidates[start..].sort_by_key(|candidate| candidate.slot);
        }
        let selected = self.queues.enqueue_ready(
            &candidates,
            matches!(self.controls.auto_mode, AutoMode::Auto),
            &mut self.controls.random,
        )?;
        if let Some(instance_id) = selected {
            let actor = self
                .roster
                .allies
                .iter_mut()
                .chain(&mut self.roster.enemies)
                .find(|actor| actor.instance_id == instance_id)
                .ok_or(Error::InvalidFormation)?;
            actor.battle.timing.enabled = false;
        }
        self.sync_registration_timer()?;
        Ok(selected)
    }

    /// Takes the next normal action after the current action and any Skill reservations finish.
    pub fn take_normal_action(&mut self) -> Result<Option<NormalAction>, Error> {
        if !self.controls.play_time_enabled || self.queues.next_skill().is_some() {
            return Ok(None);
        }
        while let Some(&(instance_id, side)) = self.queues.normal().front() {
            let roster = match side {
                Side::Ally => &self.roster.allies,
                Side::Enemy => &self.roster.enemies,
            };
            let actor = roster
                .iter()
                .find(|actor| actor.instance_id == instance_id)
                .ok_or(Error::InvalidFormation)?;
            if !can_act(&actor.battle.actor) {
                self.queues
                    .remove_incapacitated(instance_id, &mut self.controls.random)?;
                self.controls.panels = *self.queues.panels();
                continue;
            }
            let action =
                self.queues
                    .pop_normal(&mut self.controls.random)?
                    .map(|(instance_id, panel)| NormalAction {
                        instance_id,
                        side,
                        panel,
                    });
            self.controls.panels = *self.queues.panels();
            return Ok(action);
        }
        Ok(None)
    }
}
