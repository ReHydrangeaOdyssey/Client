use super::RestoredWave;
use crate::quest::runtime::queue::Queues;
use game_logic::Error;

#[derive(Debug, PartialEq, Eq)]
pub enum WaveEndDecision {
    Continue,
    Wait,
    BeginPreparation,
    BrokePoorBoxes(Vec<u32>),
    ResumeBattle,
    NextWave,
    QuestClear,
    Defeat,
}

pub struct WaveEndReadiness {
    pub turn_update_pending: bool,
    pub reactions_pending: bool,
    pub action_idle: bool,
    pub effects_idle: bool,
    pub living_units_idle: bool,
}

#[derive(Default)]
pub(super) struct State {
    preparing: bool,
    finalized: bool,
    cancelled: Vec<u32>,
    broken_boxes: std::collections::BTreeSet<u32>,
}

impl RestoredWave {
    pub(super) fn accepts_action_registration(&self) -> bool {
        !self.ending.preparing && !self.ending.finalized
    }

    pub fn evaluate_wave_end(
        &mut self,
        readiness: WaveEndReadiness,
    ) -> Result<WaveEndDecision, Error> {
        use WaveEndDecision::*;
        if self.ending.finalized || readiness.turn_update_pending || readiness.reactions_pending {
            return Ok(Wait);
        }
        let mut normal_alive = false;
        let mut boxes = Vec::new();
        for enemy in &self.roster.enemies {
            let object = self
                .metadata
                .enemy(enemy.battle.actor.id)
                .ok_or(Error::InvalidValue("Quest Wave enemy metadata"))?
                .objecttype;
            if enemy.battle.actor.hp.current_hp > 0.0 {
                normal_alive |= object == 0;
                if object == 2 {
                    boxes.push((enemy.formation_slot, enemy.instance_id));
                }
            }
        }
        let ally_alive = self
            .roster
            .allies
            .iter()
            .any(|ally| ally.battle.actor.hp.current_hp > 0.0);
        if normal_alive {
            if self.ending.preparing {
                self.ending.preparing = false;
                for actor in self
                    .roster
                    .allies
                    .iter_mut()
                    .chain(&mut self.roster.enemies)
                {
                    if self.ending.cancelled.contains(&actor.instance_id)
                        && super::wave_actions::can_act(&actor.battle.actor)
                    {
                        actor.battle.timing.enabled = true;
                    }
                }
                self.ending.cancelled.clear();
                return Ok(ResumeBattle);
            }
            if ally_alive {
                return Ok(Continue);
            }
            self.cancel_unstarted_actions()?;
            self.ending.finalized = true;
            return Ok(Defeat);
        }
        if !self.ending.preparing {
            self.cancel_unstarted_actions()?;
            self.ending.preparing = true;
            return Ok(BeginPreparation);
        }
        if !(readiness.action_idle && readiness.effects_idle && readiness.living_units_idle)
            || self.active_skill.is_some()
        {
            return Ok(Wait);
        }
        if !boxes.is_empty() {
            boxes.sort_unstable();
            let mut broken = Vec::new();
            for (_, id) in boxes {
                if self.ending.broken_boxes.contains(&id) {
                    continue;
                }
                super::drop_runtime::evaluate_enemy(
                    &mut self.drops,
                    &self.plans,
                    &self.metadata,
                    self.wave_index,
                    id,
                    &mut self.controls.random,
                )?;
                let enemy = self
                    .roster
                    .enemies
                    .iter_mut()
                    .find(|enemy| enemy.instance_id == id)
                    .ok_or(Error::InvalidFormation)?;
                enemy.battle.actor.hp.current_hp = 0.0;
                enemy.battle.timing.enabled = false;
                self.ending.broken_boxes.insert(id);
                broken.push(id);
            }
            if !broken.is_empty() {
                return Ok(BrokePoorBoxes(broken));
            }
        }
        self.ending.finalized = true;
        Ok(if self.wave_index as usize == self.plans.len() {
            QuestClear
        } else if ally_alive {
            NextWave
        } else {
            Defeat
        })
    }

    fn cancel_unstarted_actions(&mut self) -> Result<(), Error> {
        let mut empty = Queues::new(*self.queues.panels());
        empty.restore_enemy_registration(self.queues.enemy_registration_remaining())?;
        self.ending.cancelled = self.queues.normal().iter().map(|&(id, _)| id).collect();
        self.queues = empty;
        self.reserved_skills.clear();
        Ok(())
    }
}
