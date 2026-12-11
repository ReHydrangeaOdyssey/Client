use super::{Characters, Damage};
use crate::presentation::{Outcome, character_motion::Motion, geometry, revival::Revival};
use crate::serialization::value::{number, safe_integer};
use serde_json::{Value, json};

fn normal_target_timing(target: &Value, timing: &Value) -> Value {
    let mut timing = timing.as_object().cloned().unwrap_or_default();
    for (key, field) in [("gx", "gx"), ("gy", "gy"), ("sideFlag", "side_flag")] {
        if let Some(value) = target.get(field) {
            timing.insert(key.into(), value.clone());
        } else {
            timing.remove(key);
        }
    }
    Value::Object(timing)
}

impl Characters {
    pub fn schedule_damage(&mut self, id: &Value, request: &Value, timing: &Value) -> Outcome {
        self.enqueue_damage(id, request, timing, None)
    }

    pub fn schedule_turn_poison(&mut self, hit: &Value) -> Outcome {
        let target = &hit["target_instance"];
        if target.as_u64().is_none()
            || !hit["attacker_instance"].is_null()
            || hit["options"] != 2
            || hit["remaining_hp"].as_f64().is_none()
            || !hit["knocked_out"].is_boolean()
        {
            return Err("invalid Quest poison display record");
        }
        let request = self.damage_request(target)?;
        self.enqueue_timed_damage(target, &request, 0.0, 2, Some(hit.clone()))
    }

    pub fn schedule_normal_hit(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        if hit["target_instance"].as_u64() != id.as_u64() || id.as_u64().is_none() {
            return Err("normal hit target does not match damage request");
        }
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        timing.insert("options".into(), hit["options"].clone());
        self.enqueue_damage(id, request, &Value::Object(timing), Some(hit.clone()))
    }

    pub fn validate_normal_hit_display(
        &self,
        id: &Value,
        request: &Value,
        timing: &Value,
    ) -> Outcome {
        if !self.request_current(id, request) {
            return Err("stale damage request");
        }
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        timing.insert("options".into(), json!(0));
        geometry::damage_timing(&Value::Object(timing))?;
        Ok(Value::Null)
    }

    pub fn prepare_normal_hit_displays(&mut self, targets: &Value, timing: &Value) -> Outcome {
        let targets = targets.as_array().ok_or("normal hit targets required")?;
        let mut requests = Vec::with_capacity(targets.len());
        for target in targets {
            let id = &target["target_instance"];
            let request = self.damage_request(id)?;
            self.validate_normal_hit_display(id, &request, &normal_target_timing(target, timing))?;
            requests.push(request);
        }
        Ok(Value::Array(requests))
    }

    pub fn schedule_prepared_normal_hit(
        &mut self,
        target: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        self.schedule_normal_hit(
            &target["target_instance"],
            request,
            &normal_target_timing(target, timing),
            hit,
        )
    }

    pub fn schedule_reaction_hit(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: &Value,
    ) -> Outcome {
        let key = id.to_string();
        if hit["attacker_instance"] != *id
            || hit["target_instance"] == *id
            || !self.movement_current(id, request, &json!("attack"), &Value::Null)
            || !self.values[&key]
                .attack
                .as_ref()
                .is_some_and(|attack| attack.reaction_hit_pending)
        {
            return Err("stale reaction attack");
        }
        let target = &hit["target_instance"];
        let mut timing = timing.as_object().ok_or("damage timing required")?.clone();
        for (input, field) in [("gx", "gx"), ("gy", "gy"), ("sideFlag", "side_flag")] {
            timing.insert(input.into(), hit[field].clone());
        }
        timing.insert("options".into(), hit["options"].clone());
        let (delay, options) = geometry::damage_timing(&Value::Object(timing))?;
        let target_request = self.damage_request(target)?;
        self.enqueue_timed_damage(target, &target_request, delay, options, Some(hit.clone()))?;
        if let Some(attack) = self
            .values
            .get_mut(&key)
            .and_then(|actor| actor.attack.as_mut())
        {
            attack.reaction_hit_pending = false;
        }
        Ok(Value::Null)
    }

    pub fn schedule_skill_hit(
        &mut self,
        request: &Value,
        movements: &Value,
        hit: &Value,
    ) -> Outcome {
        let target = &hit["target_instance"];
        let timing = Self::skill_damage_timing(movements, hit)?;
        self.enqueue_damage(target, request, &timing, Some(hit.clone()))
    }

    pub fn schedule_skill_hits(&mut self, hits: &Value, movements: &Value) -> Outcome {
        let hits = hits.as_array().ok_or("confirmed Skill HITs required")?;
        if !movements.is_array() {
            return Err("invalid attack Skill display input");
        }
        let mut planned = Vec::new();
        let mut new_requests = std::collections::BTreeSet::new();
        for hit in hits {
            let id = &hit["target_instance"];
            let actor = self
                .values
                .get(&id.to_string())
                .ok_or("unknown damage target")?;
            let (remaining, options) =
                geometry::damage_timing(&Self::skill_damage_timing(movements, hit)?)?;
            if actor.request == 0.0 {
                new_requests.insert(id.as_u64().ok_or("invalid Skill target")?);
            }
            planned.push((id, hit, remaining, options));
        }
        self.check_request_capacity(new_requests.len())?;
        self.next_damage
            .checked_add(planned.len() as u64)
            .ok_or("Damage record limit exceeded")?;
        let scheduled = planned.len();
        for (id, hit, remaining, options) in planned {
            self.damage_request(id)?;
            let actor = self
                .values
                .get_mut(&id.to_string())
                .ok_or("unknown damage target")?;
            actor.damage.push(Damage {
                order: self.next_damage,
                remaining,
                options,
                ready: false,
                hit: Some(hit.clone()),
            });
            self.next_damage += 1;
        }
        Ok(json!({"scheduled":scheduled}))
    }

    fn skill_damage_timing(movements: &Value, hit: &Value) -> Outcome {
        if hit["target_instance"].as_u64().is_none() || !movements.is_array() {
            return Err("invalid attack Skill display input");
        }
        let mut skill = hit["timing"]
            .as_object()
            .ok_or("missing confirmed Skill timing")?
            .clone();
        skill.insert("movements".into(), movements.clone());
        Ok(json!({"options": hit["options"], "damage": hit["damage"], "skillTiming": skill}))
    }

    fn enqueue_damage(
        &mut self,
        id: &Value,
        request: &Value,
        timing: &Value,
        hit: Option<Value>,
    ) -> Outcome {
        let (remaining, options) = geometry::damage_timing(timing)?;
        self.enqueue_timed_damage(id, request, remaining, options, hit)
    }

    fn enqueue_timed_damage(
        &mut self,
        id: &Value,
        request: &Value,
        remaining: f64,
        options: u32,
        hit: Option<Value>,
    ) -> Outcome {
        let error = "stale damage request";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) || c.request == 0.0 {
            return Err(error);
        }
        let order = self.next_damage;
        self.next_damage = order.checked_add(1).ok_or("Damage record limit exceeded")?;
        c.damage.push(Damage {
            order,
            remaining,
            options,
            ready: false,
            hit,
        });
        Ok(Value::Null)
    }
    pub fn take_damage_record(
        &mut self,
        id: &Value,
        request: &Value,
        motion_locked: &Value,
    ) -> Outcome {
        self.take_ready_damage(id, request, motion_locked)
            .map(|damage| {
                damage.map_or(
                    Value::Null,
                    |damage| json!({"options":damage.options,"hit":damage.hit}),
                )
            })
    }

    pub fn take_battle_damage(&mut self) -> Vec<(u64, u32, f64, Value)> {
        let mut ready = Vec::new();
        for actor in self.values.values_mut() {
            let locked = actor.display.locked();
            actor.damage.retain_mut(|damage| {
                if damage.ready
                    && (!locked || damage.options & geometry::BYPASS_DAMAGE_LOCK != 0)
                    && let Some(hit) = damage.hit.take()
                {
                    ready.push((damage.order, damage.options, actor.request, hit));
                    false
                } else {
                    true
                }
            });
        }
        ready.sort_by_key(|(order, _, _, _)| *order);
        ready
    }

    pub fn present_battle_damage(&mut self, record: &Value) -> Outcome {
        let hit = &record["hit"];
        let id = hit["target_instance"]
            .as_u64()
            .ok_or("Invalid damage target")?;
        let request = safe_integer(&record["request"]).ok_or("Invalid damage request")?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown damage target")?;
        if target.request != request {
            return Ok(Value::Null);
        }
        let order = record["order"]
            .as_str()
            .and_then(|order| order.parse::<u64>().ok());
        let apply_hp =
            target.heal_order == 0 || order.is_some_and(|order| order >= target.heal_order);
        let status = if let Some(status) = hit["status_applied"].as_u64() {
            let release_order = target
                .status_release_order
                .get(usize::try_from(status).map_err(|_| "Invalid confirmed target status")?)
                .ok_or("Invalid confirmed target status")?;
            let order = order.ok_or("Invalid damage order")?;
            (order >= *release_order).then_some(status as u8)
        } else {
            None
        };
        let mut motion =
            target
                .display
                .apply_battle_damage(hit, &record["options"], status, apply_hp)?;
        if let Some(fields) = motion.as_object_mut() {
            fields.insert("id".into(), json!(id));
            fields.insert("request".into(), json!(request));
        }
        Ok(motion)
    }

    pub fn confirm_knockout(&mut self, id: &Value) -> Outcome {
        self.present_confirmed_motion(id, Motion::confirm_knockout)
    }

    pub fn confirm_heal(&mut self, heal: &Value) -> Outcome {
        let id = &heal["target_instance_id"];
        let hp = heal["hp"].as_f64().ok_or("Missing confirmed heal HP")? as f32;
        let movement = self.present_confirmed_motion(id, |motion| motion.confirm_heal(hp))?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown heal target")?;
        target.heal_order = self.next_damage;
        Ok(movement)
    }

    fn support_inputs(update: &Value) -> Result<(f32, Vec<u8>), &'static str> {
        let hp = update["hp"]
            .as_f64()
            .ok_or("Missing confirmed support HP")? as f32;
        let statuses = update["statuses"]
            .as_array()
            .ok_or("Invalid support statuses")?
            .iter()
            .map(|status| status.as_u64().filter(|id| *id <= 4).map(|id| id as u8))
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid support status ID")?;
        Ok((hp, statuses))
    }

    pub fn confirm_support(&mut self, update: &Value) -> Outcome {
        let id = &update["instance_id"];
        let (hp, statuses) = Self::support_inputs(update)?;
        let movement =
            self.present_confirmed_motion(id, |motion| motion.confirm_support(hp, Some(statuses)))?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown support target")?;
        // The support result supersedes earlier HIT records for both HP and status.
        target.heal_order = self.next_damage;
        target.status_release_order.fill(self.next_damage);
        Ok(movement)
    }

    pub fn confirm_revival(&mut self, update: &Value, display: &Value) -> Outcome {
        let id = &update["instance_id"];
        if update["previous_hp"].as_f64() != Some(0.0) {
            return Err("Missing confirmed Quest revival");
        }
        let (hp, statuses) = Self::support_inputs(update)?;
        let mut motion = self
            .values
            .get(&id.to_string())
            .ok_or("Unknown revival target")?
            .display
            .clone();
        let mut movement = motion.confirm_revival(hp, statuses)?;
        let revival = Revival::new(display, hp)?;
        let request = self.next_request()?;
        self.begin_request(id, &request)?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown revival target")?;
        target.display = motion;
        target.current = target.home;
        target.destination = target.home;
        target.revival = Some(revival);
        if let Some(fields) = movement.as_object_mut() {
            fields.insert("id".into(), id.clone());
            fields.insert("request".into(), request);
        }
        Ok(movement)
    }

    pub fn take_revival_events(&mut self) -> Value {
        let events: Vec<_> = self
            .values
            .iter_mut()
            .filter_map(|(id, actor)| {
                let events = actor.revival.as_mut()?.take();
                let id = id.parse::<u32>().ok()?;
                (!events.as_array()?.is_empty()).then(|| json!({"instance_id":id,"events":events}))
            })
            .collect();
        json!(events)
    }

    pub fn confirm_status_release(&mut self, id: &Value, released: &Value) -> Outcome {
        let released = released.as_array().ok_or("Invalid released statuses")?;
        let statuses = released
            .iter()
            .map(|value| value.as_u64().filter(|id| *id <= 4).map(|id| id as u8))
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid released status ID")?;
        let movement =
            self.present_confirmed_motion(id, |motion| motion.confirm_status_release(&statuses))?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown reaction target")?;
        // The next enqueue order separates pre-release records from later status applications.
        for status in statuses {
            target.status_release_order[usize::from(status)] = self.next_damage;
        }
        Ok(movement)
    }

    fn present_confirmed_motion(
        &mut self,
        id: &Value,
        apply: impl FnOnce(&mut Motion) -> Outcome,
    ) -> Outcome {
        let request = self.damage_request(id)?;
        let target = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown reaction target")?;
        let mut motion = apply(&mut target.display)?;
        if let Some(fields) = motion.as_object_mut() {
            fields.insert("id".into(), id.clone());
            fields.insert("request".into(), request);
        }
        Ok(motion)
    }

    fn take_ready_damage(
        &mut self,
        id: &Value,
        request: &Value,
        motion_locked: &Value,
    ) -> Result<Option<Damage>, &'static str> {
        let error = "stale damage request";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) {
            return Err(error);
        }
        let locked = motion_locked.as_bool().ok_or(error)? || c.display.locked();
        Ok(c.damage
            .iter()
            .position(|damage| {
                damage.ready && (!locked || damage.options & geometry::BYPASS_DAMAGE_LOCK != 0)
            })
            .map(|index| c.damage.remove(index)))
    }
}
