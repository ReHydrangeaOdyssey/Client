use super::{Outcome, Point, character_motion::Motion, geometry, lerp, point};
use crate::serialization::value::{integer, number, safe_integer};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(serde::Deserialize)]
struct FormationActor {
    instance_id: u32,
    formation_slot: u8,
    ally: bool,
    conditions: Value,
}

#[derive(serde::Deserialize)]
struct FieldActor {
    instance_id: u32,
    ally: bool,
    boss_type: Option<u8>,
    state: u8,
}

#[derive(serde::Deserialize)]
struct FieldLayout {
    parent_matrix: super::animation::Matrix,
    origin: Value,
    size: Value,
}

const JUMP_SECONDS: f64 = 0.20;
const JUMP_HEIGHT: f64 = 120.0;
const FINISH_SECONDS: f64 = 0.25;
const RUN_SECONDS: f64 = 1.0;
const EXIT_SECONDS: f64 = 2.0;

#[derive(Clone, Copy, PartialEq, Eq)]
enum MovementKind {
    Jump,
    Run,
    Exit,
}

struct Movement {
    start: Point,
    elapsed: f64,
    delay: f64,
    kind: MovementKind,
}
struct Damage {
    order: u64,
    remaining: f64,
    options: u32,
    ready: bool,
    hit: Option<Value>,
}
#[derive(Clone)]
struct Attack {
    phase: &'static str,
    jumping: bool,
    second: &'static str,
    destination: Option<Point>,
    remaining: f64,
    missing_movement: bool,
    reaction_hit_pending: bool,
}

impl Attack {
    fn awaits_movement(&self) -> bool {
        matches!(
            self.phase,
            "attack_in" | "attack" | "attack2" | "attack_out" | "landing"
        )
    }
}
const RETIREMENT_SECONDS: f64 = 0.25;
const RETIREMENT_DRAW_STATE: u8 = 5;

struct Character {
    base: Point,
    home: Point,
    destination: Point,
    current: Point,
    center: Point,
    head: Point,
    center_y: f64,
    head_y: f64,
    scale: f64,
    request: f64,
    consumed: bool,
    movement: Option<Movement>,
    attack: Option<Attack>,
    damage: Vec<Damage>,
    status_release_order: [u64; 5],
    heal_order: u64,
    previous_voice: i64,
    display: Motion,
    revival: Option<super::revival::Revival>,
    retirement_remaining: Option<f64>,
}

#[derive(Default)]
pub struct Characters {
    values: BTreeMap<String, Character>,
    last_request: f64,
    next_damage: u64,
}

impl Characters {
    pub fn begin_retirement(&mut self, ids: &Value) -> Outcome {
        let ids = ids.as_array().ok_or("Invalid Quest retirement targets")?;
        if ids
            .iter()
            .any(|id| !self.values.contains_key(&id.to_string()))
        {
            return Err("Invalid Quest retirement target");
        }
        for id in ids {
            let actor = self
                .values
                .get_mut(&id.to_string())
                .ok_or("Invalid Quest retirement target")?;
            actor.movement = None;
            actor.retirement_remaining.get_or_insert(RETIREMENT_SECONDS);
        }
        Ok(Value::Null)
    }

    pub fn retirement_pending(&self) -> bool {
        self.values
            .values()
            .any(|actor| actor.retirement_remaining.is_some_and(|time| time > 0.0))
    }

    pub fn wave_end_readiness(&self) -> Value {
        let mut actors = self.values.values();
        let action_idle = actors.clone().all(|actor| {
            actor.movement.is_none()
                && actor
                    .attack
                    .as_ref()
                    .is_none_or(|attack| matches!(attack.phase, "complete" | "wait"))
        });
        let effects_idle = actors.clone().all(|actor| {
            actor.damage.is_empty()
                && actor
                    .revival
                    .as_ref()
                    .is_none_or(super::revival::Revival::settled)
        });
        let living_units_idle = actors.all(|actor| actor.display.settled());
        json!({
            "action_idle":action_idle,
            "effects_idle":effects_idle,
            "living_units_idle":living_units_idle,
        })
    }

    pub fn field_models(&self, roster: &Value, layout: &Value, camera: &Value) -> Outcome {
        let error = "Invalid Quest field layout";
        let units: Vec<FieldActor> = serde::Deserialize::deserialize(roster).map_err(|_| error)?;
        let layout: FieldLayout = serde::Deserialize::deserialize(layout).map_err(|_| error)?;
        let scale = number(&camera["scale"]).ok_or(error)?;
        let mut models = Vec::new();
        for unit in units {
            let actor = self
                .values
                .get(&unit.instance_id.to_string())
                .ok_or(error)?;
            if !actor.display.visible() || actor.retirement_remaining == Some(0.0) {
                continue;
            }
            let world = json!(actor.current);
            let state = actor
                .retirement_remaining
                .map_or(unit.state, |_| RETIREMENT_DRAW_STATE);
            let flags =
                json!({"sideFlag":unit.ally,"state":state,"bossType":unit.boss_type.unwrap_or(0)});
            let Some(z) = number(&geometry::draw_order(&world, &flags)?) else {
                continue;
            };
            let projected = geometry::dispatch(
                "fieldPosition",
                &json!([world, layout.origin, layout.size, camera]),
            )?;
            let p = point(&projected).ok_or(error)?;
            // Model root = parent × translate(projected) × scale(field scale × character scale).
            let s = scale * actor.scale;
            let matrix =
                super::animation::multiply(layout.parent_matrix, [s, 0.0, 0.0, s, p.x, p.y]);
            // Linear root alpha = remaining retirement time / total retirement time.
            let alpha = actor
                .retirement_remaining
                .map_or(1.0, |remaining| remaining / RETIREMENT_SECONDS);
            models.push((
                z,
                json!({"instance_id":unit.instance_id,"matrix":matrix,"alpha":alpha}),
            ));
        }
        models.sort_by(|(a, _), (b, _)| a.total_cmp(b));
        Ok(json!(
            models.into_iter().map(|(_, item)| item).collect::<Vec<_>>()
        ))
    }

    pub fn initialize_wave(&mut self, roster: &Value) -> Outcome {
        let units: Vec<FormationActor> = serde::Deserialize::deserialize(roster)
            .map_err(|_| "Invalid Quest presentation roster")?;
        let mut next = Self {
            last_request: self.last_request,
            ..Self::default()
        };
        for unit in units {
            let id = json!(unit.instance_id);
            let position = geometry::dispatch(
                "formationPosition",
                &json!([
                    unit.formation_slot,
                    if unit.ally { "RIGHT" } else { "LEFT" },
                ]),
            )?;
            next.add(&id, &position, &Value::Null)?;
            let character = next
                .values
                .get_mut(&id.to_string())
                .ok_or("Invalid Quest presentation roster")?;
            character.display.initialize_wave(&unit.conditions)?;
        }
        *self = next;
        Ok(Value::Null)
    }

    pub fn add(&mut self, id: &Value, base: &Value, options: &Value) -> Outcome {
        let error = "invalid character position";
        if self.values.contains_key(&id.to_string()) {
            return Err(error);
        }
        let base = point(base).ok_or(error)?;
        let home = options
            .get("home")
            .map(point)
            .unwrap_or(Some(base))
            .ok_or(error)?;
        let center_y = options
            .get("centerY")
            .map(number)
            .unwrap_or(Some(geometry::CENTER_Y))
            .ok_or(error)?;
        let head_y = options
            .get("headY")
            .map(number)
            .unwrap_or(Some(geometry::HEAD_Y))
            .ok_or(error)?;
        let scale = options
            .get("scale")
            .map(number)
            .unwrap_or(Some(geometry::CHARACTER_SCALE))
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let mid = options
            .get("mid")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!({"x":0.0,"y":center_y}));
        let top = options
            .get("top")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!({"x":0.0,"y":head_y}));
        let offsets = geometry::offsets(&json!({"scale":scale,"mid":mid,"top":top}))?;
        let center = point(&offsets["center"]).ok_or(error)?;
        let head = point(&offsets["head"]).ok_or(error)?;
        self.values.insert(
            id.to_string(),
            Character {
                base,
                home,
                destination: home,
                current: home,
                center,
                head,
                center_y,
                head_y,
                scale,
                request: 0.0,
                consumed: false,
                movement: None,
                attack: None,
                damage: Vec::new(),
                previous_voice: -1,
                display: Motion::default(),
                status_release_order: [0; 5],
                heal_order: 0,
                revival: None,
                retirement_remaining: None,
            },
        );
        Ok(Value::Null)
    }
    pub fn begin_request(&mut self, id: &Value, request: &Value) -> Outcome {
        self.replace_request(id, request, false)
    }
    fn replace_request(&mut self, id: &Value, request: &Value, preserve_damage: bool) -> Outcome {
        let error = "stale motion request";
        let request = safe_integer(request)
            .filter(|v| *v > self.last_request)
            .ok_or(error)?;
        let character = self.values.get_mut(&id.to_string()).ok_or(error)?;
        self.last_request = request;
        character.request = request;
        character.consumed = false;
        character.movement = None;
        character.attack = None;
        if !preserve_damage {
            character.damage.clear();
        }
        character.revival = None;
        character.display.cancel();
        Ok(Value::Null)
    }
    pub fn reset_voices(&mut self) {
        for character in self.values.values_mut() {
            character.previous_voice = -1;
        }
    }
    pub fn has(&self, id: &Value) -> bool {
        self.values.contains_key(&id.to_string())
    }
    pub fn normal_attack_voice(&mut self, id: &Value, request: &Value, input: &Value) -> Outcome {
        if !self.has(id) {
            return Ok(Value::Null);
        }
        let combo = input["comboCount"]
            .as_u64()
            .ok_or("invalid attack-start combo")?;
        let tray = input["trayType"]
            .as_u64()
            .ok_or("invalid voice tray type")?;
        // Voice = 16 when pre-hit combo >= 2, otherwise 17 for tray >= 5, else 15.
        let voice = if combo >= 2 {
            16
        } else if tray >= 5 {
            17
        } else {
            15
        };
        self.numbered_voice(id, request, input, voice)
    }
    pub fn numbered_voice(
        &mut self,
        id: &Value,
        request: &Value,
        input: &Value,
        voice: i64,
    ) -> Outcome {
        let Some(character) = self.values.get_mut(&id.to_string()) else {
            return Ok(Value::Null);
        };
        if Some(character.request) != safe_integer(request) || character.consumed {
            return Err("stale voice request");
        }
        match input["side"].as_str() {
            Some("LEFT") => return Ok(Value::Null),
            Some("RIGHT") => {}
            _ => return Err("invalid voice side"),
        }
        if voice <= 0 || character.previous_voice == voice {
            return Ok(Value::Null);
        }
        let character_id = input["characterId"]
            .as_u64()
            .filter(|v| *v < u64::from(u32::MAX))
            .ok_or("invalid voice character ID")?;
        let prologue = input["prologue"].as_bool().ok_or("invalid voice context")?;
        let prefix = if prologue { "prologue_char" } else { "vo_char" };
        let reference = format!("voice/{prefix}_{character_id:04}_{voice:03}_hca.hca");
        // Shared numbered state changes on request, even if decoding or playback later fails.
        character.previous_voice = voice;
        Ok(json!({"voiceNumber":voice,"reference":reference}))
    }
    pub fn conversation_voice(
        &mut self,
        id: &Value,
        request: &Value,
        input: &Value,
        start: bool,
    ) -> Outcome {
        if !self.has(id) {
            return Ok(Value::Null);
        }
        let character = &self.values[&id.to_string()];
        if Some(character.request) != safe_integer(request) || character.consumed {
            return Err("stale voice request");
        }
        if let Some(name) = input["explicitName"].as_str().filter(|s| !s.is_empty()) {
            return Ok(json!({"explicitName":name}));
        }
        self.numbered_voice(id, request, input, if start { 13 } else { 14 })
    }
    pub fn jump(&mut self, id: &Value, request: &Value, destination: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale motion event")?;
        if Some(c.request) != number(request) || c.request == 0.0 || c.consumed {
            return Err("stale motion event");
        }
        let destination = point(destination).ok_or("jump destination required")?;
        start_jump(c, destination);
        Ok(Value::Null)
    }
    pub fn snapshot(&self, id: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        Ok(
            json!({"base":c.base,"home":c.home,"destination":c.destination,"current":c.current,
            "center":c.center,"head":c.head,"centerY":c.center_y,"headY":c.head_y,"scale":c.scale,
            "motion":c.attack.as_ref().map(|a|a.phase),"display":c.display.snapshot()}),
        )
    }
    pub fn run(&mut self, id: &Value, request: &Value, input: &Value) -> Outcome {
        let error = "Invalid run request";
        let exiting = input["exiting"].as_bool().ok_or(error)?;
        let delay = number(&input["delaySeconds"])
            .filter(|v| *v >= 0.0 && *v <= if exiting { 0.25 } else { 0.5 })
            .ok_or(error)?;
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != safe_integer(request) || c.consumed {
            return Err("Stale run request");
        }
        let destination = if exiting {
            Point {
                x: c.current.x - 1280.0,
                y: c.current.y + 720.0,
            }
        } else {
            point(&input["destination"]).ok_or(error)?
        };
        if !destination.x.is_finite() || !destination.y.is_finite() {
            return Err(error);
        }
        if !c.display.start_run(exiting)? {
            c.consumed = true;
            if !exiting {
                c.current = destination;
                c.destination = destination;
                c.movement = None;
                c.attack = None;
            }
            return Ok(json!({"started":false}));
        }
        c.attack = None;
        c.consumed = true;
        c.destination = destination;
        c.movement = Some(Movement {
            start: c.current,
            elapsed: 0.0,
            delay: if delay < 0.016 { 0.0 } else { delay },
            kind: if exiting {
                MovementKind::Exit
            } else {
                MovementKind::Run
            },
        });
        Ok(json!({"started":true,"se":if exiting { None } else { Some(57) }}))
    }
    pub fn hit(&self, id: &Value, pointer: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        geometry::body_hit(pointer, &json!(c.current), &json!(c.center))
    }
    pub fn motion_command(
        &mut self,
        id: &Value,
        request: &Value,
        operation: &str,
        input: &Value,
    ) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("Unknown character")?;
        if Some(c.request) != safe_integer(request) {
            return Err("Stale character motion request");
        }
        if operation == "reviveEvents" {
            return Ok(c.revival.as_mut().map_or_else(|| json!([]), |r| r.take()));
        }
        let revival = if operation == "revive" {
            Some(super::revival::Revival::new(
                input,
                c.display.revived_hp()?,
            )?)
        } else {
            None
        };
        let result = c.display.call(operation, input)?;
        if operation == "revive" {
            c.revival = revival;
            c.current = c.home;
            c.destination = c.home;
            c.movement = None;
            c.attack = None;
            c.damage.clear();
        } else if result["visible"] == false || (operation == "victory" && result["name"] == "win")
        {
            c.movement = None;
            c.attack = None;
        }
        Ok(result)
    }
    pub fn draw_order(&self, id: &Value, flags: &Value) -> Outcome {
        let c = self
            .values
            .get(&id.to_string())
            .ok_or("unknown character")?;
        geometry::draw_order(&json!(c.current), flags)
    }
    pub fn set_home(&mut self, id: &Value, home: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("invalid character home")?;
        c.home = point(home).ok_or("invalid character home")?;
        Ok(Value::Null)
    }
    pub fn begin_attack(&mut self, id: &Value, request: &Value, options: &Value) -> Outcome {
        self.begin_attack_motion(id, request, options, None)
    }
    fn begin_attack_motion(
        &mut self,
        id: &Value,
        request: &Value,
        options: &Value,
        reaction: Option<&str>,
    ) -> Outcome {
        let error = "attack display inputs required";
        if !options.is_object() {
            return Err(error);
        }
        if self
            .values
            .get(&id.to_string())
            .and_then(|c| c.attack.as_ref())
            .is_some_and(|a| !matches!(a.phase, "wait" | "complete"))
        {
            return Err("attack display busy");
        }
        let boss = integer(&options["bossType"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let kind = integer(&options["type"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let tray = integer(&options["trayType"])
            .filter(|v| *v >= 0.0)
            .ok_or(error)?;
        let targetless = options["targetless"].as_bool().ok_or(error)?;
        let special = if targetless {
            false
        } else {
            options["special"].as_bool().ok_or(error)?
        };
        let jumping = reaction != Some("counter") && boss < 2.0 && kind != 4.0;
        let destination = if jumping {
            let mut jump_options = options.clone();
            if reaction == Some("pursuit") {
                jump_options["followUp"] = json!(true);
            }
            Some(point(&geometry::attack_destination(&jump_options)?).ok_or(error)?)
        } else {
            None
        };
        // A reaction can start while a confirmed hit on its attacker is pending.
        self.replace_request(id, request, reaction.is_some())?;
        let second = if reaction.is_some() {
            false
        } else if targetless {
            boss > 1.0 && tray > 4.0
        } else {
            special
        };
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale motion request")?;
        c.attack = Some(Attack {
            phase: "attack_in",
            jumping,
            second: if second { "attack2" } else { "attack" },
            destination,
            remaining: 0.0,
            missing_movement: false,
            reaction_hit_pending: reaction.is_some(),
        });
        c.display.lock_attack();
        Ok(Value::Null)
    }
    pub fn start_normal_attack(&mut self, id: &Value, options: &Value) -> Outcome {
        let request = self.next_request()?;
        self.begin_attack(id, &request, options)?;
        Ok(request)
    }
    pub fn start_reaction_attack(&mut self, id: &Value, options: &Value, kind: &Value) -> Outcome {
        let kind = kind
            .as_str()
            .filter(|kind| matches!(*kind, "counter" | "pursuit"))
            .ok_or("Invalid normal reaction kind")?;
        let request = self.next_request()?;
        self.begin_attack_motion(id, &request, options, Some(kind))?;
        Ok(request)
    }
    fn next_request(&self) -> Outcome {
        self.check_request_capacity(1)?;
        Ok(json!(self.last_request + 1.0))
    }
    fn check_request_capacity(&self, count: usize) -> Result<(), &'static str> {
        const MAX_SAFE_REQUEST: f64 = 9_007_199_254_740_991.0;
        if count as f64 > MAX_SAFE_REQUEST - self.last_request {
            return Err("Motion request ID exhausted");
        }
        Ok(())
    }
    pub fn damage_request(&mut self, id: &Value) -> Outcome {
        let actor = self
            .values
            .get(&id.to_string())
            .ok_or("unknown damage target")?;
        if actor.request > 0.0 {
            return Ok(json!(actor.request));
        }
        let request = self.next_request()?;
        self.begin_request(id, &request)?;
        Ok(request)
    }
    pub fn cancel(&mut self, id: &Value, request: &Value) -> Outcome {
        let c = self
            .values
            .get_mut(&id.to_string())
            .ok_or("stale cancellation")?;
        if Some(c.request) != number(request) {
            return Err("stale cancellation");
        }
        c.attack = None;
        c.movement = None;
        c.damage.clear();
        c.request = 0.0;
        c.revival = None;
        c.consumed = true;
        c.display.cancel();
        Ok(Value::Null)
    }
    pub fn movement_event(
        &mut self,
        id: &Value,
        request: &Value,
        motion: &Value,
        event: &Value,
    ) -> Outcome {
        let error = "stale movement event";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        let attack = c.attack.as_ref().ok_or(error)?;
        if Some(c.request) != number(request)
            || motion.as_str() != Some(attack.phase)
            || !attack.awaits_movement()
        {
            return Err(error);
        }
        let event = integer(event)
            .filter(|v| [0.0, 1.0, 2.0].contains(v))
            .ok_or("invalid MovementEvent")?;
        if event == 0.0 {
            return Ok(json!({"completed":false}));
        }
        Ok(json!({"completed": Self::finish_attack_movement(c)?}))
    }

    pub fn missing_attack_movement(
        &mut self,
        id: &Value,
        request: &Value,
        motion: &Value,
    ) -> Outcome {
        let error = "stale missing movement notification";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        let attack = c.attack.as_mut().ok_or(error)?;
        if Some(c.request) != safe_integer(request)
            || motion.as_str() != Some(attack.phase)
            || !attack.awaits_movement()
        {
            return Err(error);
        }
        attack.missing_movement = true;
        Ok(Value::Null)
    }

    pub fn movement_current(
        &self,
        id: &Value,
        request: &Value,
        name: &Value,
        serial: &Value,
    ) -> bool {
        let Some(c) = self.values.get(&id.to_string()) else {
            return false;
        };
        if c.request == 0.0 || Some(c.request) != safe_integer(request) {
            return false;
        }
        if serial.is_null() {
            c.attack
                .as_ref()
                .is_some_and(|attack| attack.awaits_movement() && name == attack.phase)
        } else {
            let current = c.display.snapshot();
            current["name"] == *name && current["serial"] == *serial
        }
    }

    pub fn request_current(&self, id: &Value, request: &Value) -> bool {
        self.values
            .get(&id.to_string())
            .is_some_and(|c| c.request != 0.0 && Some(c.request) == safe_integer(request))
    }

    fn finish_attack_movement(c: &mut Character) -> Result<bool, &'static str> {
        let mut attack = c.attack.clone().ok_or("missing attack movement")?;
        attack.missing_movement = false;
        match attack.phase {
            "attack_in" | "attack_out" => {
                let outbound = attack.phase == "attack_in";
                if attack.jumping {
                    start_jump(
                        c,
                        if outbound {
                            attack.destination.ok_or("jump destination required")?
                        } else {
                            c.home
                        },
                    );
                    attack.phase = if outbound { "outbound" } else { "homebound" };
                } else {
                    attack.phase = if outbound { attack.second } else { "complete" };
                }
            }
            "landing" => attack.phase = "wait",
            _ if attack.jumping => {
                c.movement = None;
                attack.remaining = FINISH_SECONDS;
                attack.phase = "finish_wait";
            }
            _ => attack.phase = "attack_out",
        }
        let completed = matches!(attack.phase, "complete" | "wait");
        if completed {
            c.display.cancel();
        }
        c.attack = Some(attack);
        Ok(completed)
    }
    pub fn continue_attack(&mut self, id: &Value, request: &Value) -> Outcome {
        let error = "stale attack progression";
        let c = self.values.get_mut(&id.to_string()).ok_or(error)?;
        if Some(c.request) != number(request) {
            return Err(error);
        }
        let a = c.attack.as_mut().ok_or(error)?;
        a.phase = match a.phase {
            "await_attack" => a.second,
            "await_return" => "attack_out",
            _ => return Err("attack queue progression not ready"),
        };
        Ok(Value::Null)
    }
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
        let revival = super::revival::Revival::new(display, hp)?;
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
    pub fn clear(&mut self) {
        self.values.clear();
    }
    pub fn advance(&mut self, seconds: f64) -> Result<(), &'static str> {
        for c in self.values.values_mut() {
            if let Some(remaining) = &mut c.retirement_remaining {
                *remaining = (*remaining - seconds).max(0.0);
            }
            if let Some(revival) = c.revival.as_mut() {
                revival.advance(seconds);
            }
            for delay in &mut c.damage {
                // Positive timers only subtract this update; eligibility starts on the next update.
                delay.ready = delay.remaining <= 0.0;
                if !delay.ready {
                    delay.remaining -= seconds;
                }
            }
            if let Some(a) = c.attack.as_mut().filter(|a| a.phase == "finish_wait") {
                a.remaining = (a.remaining - seconds).max(0.0);
                if a.remaining == 0.0 {
                    a.phase = "await_return";
                }
            }
            let Some(m) = c.movement.as_mut() else {
                continue;
            };
            let elapsed = (seconds - m.delay).max(0.0);
            m.delay = (m.delay - seconds).max(0.0);
            m.elapsed += elapsed;
            let duration = match m.kind {
                MovementKind::Jump => JUMP_SECONDS,
                MovementKind::Run => RUN_SECONDS,
                MovementKind::Exit => EXIT_SECONDS,
            };
            let p = (m.elapsed / duration).min(1.0);
            // Normal run P=S+(D-S)*u^(1/8); exit is linear. Jump adds 4*height*u*(1-u).
            let ratio = if m.kind == MovementKind::Run {
                p.powf(1.0 / 8.0)
            } else {
                p
            };
            let height = if m.kind == MovementKind::Jump {
                4.0 * JUMP_HEIGHT * p * (1.0 - p)
            } else {
                0.0
            };
            c.current = Point {
                x: lerp(m.start.x, c.destination.x, ratio),
                y: lerp(m.start.y, c.destination.y, ratio) + height,
            };
            if p == 1.0 {
                let kind = m.kind;
                c.movement = None;
                if kind == MovementKind::Run {
                    c.display.finish_run()?;
                }
                if let Some(a) = c.attack.as_mut() {
                    a.phase = match a.phase {
                        "outbound" => "await_attack",
                        "homebound" => "landing",
                        other => other,
                    };
                }
            }
        }
        Ok(())
    }

    pub fn finish_missing_movements(&mut self) -> Result<(), &'static str> {
        for c in self.values.values_mut() {
            if c.display.finish_missing_movement()? {
                c.movement = None;
                c.attack = None;
            }
            if c.attack
                .as_ref()
                .is_some_and(|attack| attack.missing_movement)
            {
                Self::finish_attack_movement(c)?;
            }
        }
        Ok(())
    }
}

fn start_jump(character: &mut Character, destination: Point) {
    character.consumed = true;
    character.destination = destination;
    character.movement = Some(Movement {
        start: character.current,
        elapsed: 0.0,
        delay: 0.0,
        kind: MovementKind::Jump,
    });
}
