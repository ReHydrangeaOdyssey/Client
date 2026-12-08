use super::Characters;
use crate::presentation::Outcome;
use crate::serialization::value::safe_integer;
use serde_json::{Value, json};

impl Characters {
    pub fn reset_voices(&mut self) {
        for character in self.values.values_mut() {
            character.previous_voice = -1;
        }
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
}
