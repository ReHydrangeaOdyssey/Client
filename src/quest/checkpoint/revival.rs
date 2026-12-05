use super::RestoredWave;
use crate::quest::runtime::{order, queue::Side};
use game_logic::Error;

impl RestoredWave {
    /// Restores a target already selected by the Skill's revival rules.
    pub fn revive_target(
        &mut self,
        instance_id: u32,
        side: Side,
        rate: f32,
    ) -> Result<bool, Error> {
        if !rate.is_finite() || rate <= 0.0 {
            return Ok(false);
        }
        let living = self
            .roster
            .allies
            .iter()
            .chain(&self.roster.enemies)
            .filter(|placed| placed.battle.actor.hp.current_hp > 0.0)
            .count();
        let roster = match side {
            Side::Ally => &mut self.roster.allies,
            Side::Enemy => &mut self.roster.enemies,
        };
        let target = roster
            .iter_mut()
            .find(|target| target.instance_id == instance_id)
            .ok_or(Error::InvalidFormation)?;
        let battle = &mut target.battle;
        let hp = &mut battle.actor.hp;
        if hp.current_hp != 0.0 || !hp.max_hp.is_finite() || hp.max_hp <= 0.0 {
            return Ok(false);
        }
        let mut next_random = self.controls.random.clone();
        let wait = order::rewait(
            battle.timing.speed_base,
            living + 1,
            battle.actor.attack,
            &mut next_random,
        )?;
        let mut timing = battle.timing.clone();
        timing.speed_current = timing.speed_base;
        timing.set(wait)?;
        timing.enabled = true;
        self.queues
            .remove_incapacitated(instance_id, &mut next_random)?;
        self.reserved_skills.remove(&instance_id);
        self.controls.panels = *self.queues.panels();
        // Revival HP = min(maximum HP, max(1, trunc(maximum HP × adjusted rate))).
        hp.current_hp = (hp.max_hp * rate).trunc().max(1.0).min(hp.max_hp);
        battle.actor.status_abnormalities.clear();
        battle.temporary_skills.clear();
        battle.next_normal_attack.clear();
        battle.timing = timing;
        self.controls.random = next_random;
        Ok(true)
    }
}
