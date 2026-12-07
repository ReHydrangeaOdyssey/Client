use super::{AutoMode, PlacedCombatant, RestoredWave, wave_actions::can_act};
use crate::quest::runtime::queue::Side;
use game_logic::Error;
use serde_json::{Value, json};

impl RestoredWave {
    pub fn battle_view(&self) -> Value {
        let accepts_input = self.accepts_action_registration();
        let combatant = |placed: &PlacedCombatant| {
            let battle = &placed.battle;
            let actor = &battle.actor;
            let occupied = self
                .queues
                .normal()
                .iter()
                .any(|&(id, _)| id == placed.instance_id);
            let ready = accepts_input
                && self.controls.play_time_enabled
                && !occupied
                && battle.timing.enabled
                && battle.timing.remaining == 0.0
                && can_act(actor);
            json!({
                "instance_id":placed.instance_id,"id":actor.id,"formation_slot":placed.formation_slot,
                "occupied_slots":placed.occupied_slots,"hp":actor.hp.current_hp,"max_hp":actor.hp.max_hp,
                "remaining_wait_seconds":battle.timing.remaining,"remaining_wait_max_seconds":battle.timing.maximum,
                "skill_gauge":battle.skill_gauge,"normal_ready":ready,"normal_reserved":occupied,
                "skill_reserved":self.reserved_skills.contains_key(&placed.instance_id),
            })
        };
        let actions: Vec<_> = self
            .queues
            .normal()
            .iter()
            .map(|&(id, side)| json!({"instance_id":id,"ally":side == Side::Ally}))
            .collect();
        json!({
            "wave_index": self.wave_index, "wave_count":self.plans.len(),
            "current_turn":self.current_turn,
            "turn_heals":self.turn_heals,
            "action_heals":self.action_heals,
            "auto_mode":self.controls.auto_mode,"speed_multiplier":self.controls.speed_multiplier,
            "accepts_input":accepts_input,"awaiting_checkpoint":self.awaiting_checkpoint(),
            "active_normal_instance_id":self.active_normal.as_ref().map(|active| active.instance_id),
            "turn_reactions_pending":!self.pending_turn_reactions.is_empty(),
            "allies":self.roster.allies.iter().map(combatant).collect::<Vec<_>>(),
            "enemies":self.roster.enemies.iter().map(combatant).collect::<Vec<_>>(),
            "normal_actions":actions,"panels":self.queues.panels().map(|panel| panel.tray_type()),
        })
    }

    pub fn set_battle_speed(&mut self, speed: u8) -> Result<(), Error> {
        if !self.accepts_action_registration() || !matches!(speed, 1 | 2 | 4) {
            return Err(Error::InvalidValue("Quest battle speed"));
        }
        self.controls.speed_multiplier = speed;
        Ok(())
    }

    pub fn set_battle_auto(&mut self, enabled: bool) -> Result<(), Error> {
        if !self.accepts_action_registration() {
            return Err(Error::InvalidValue("Quest battle auto mode"));
        }
        self.controls.auto_mode = if enabled {
            AutoMode::Auto
        } else {
            AutoMode::Manual
        };
        Ok(())
    }
}
