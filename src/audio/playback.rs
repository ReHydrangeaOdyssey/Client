use serde_json::{Value, json};
use std::collections::BTreeMap;

struct Playback {
    kind: String,
    hash: Value,
}
pub struct Mixer {
    volumes: BTreeMap<String, f64>,
    active: BTreeMap<u64, Playback>,
    serial: u64,
    epoch: u64,
    bgm: Option<u64>,
    pending: Option<Value>,
}
impl Default for Mixer {
    fn default() -> Self {
        Self {
            volumes: ["bgm", "se", "voice", "video"]
                .into_iter()
                .map(|s| (s.to_owned(), 1.0))
                .collect(),
            active: BTreeMap::new(),
            serial: 0,
            epoch: 0,
            bgm: None,
            pending: None,
        }
    }
}
impl Mixer {
    fn begin(&mut self, kind: &str, hash: &Value, running: bool) -> Result<Value, &'static str> {
        let volume = *self.volumes.get(kind).ok_or("Invalid audio category")?;
        let mut stop = None;
        if kind == "bgm" {
            if self
                .bgm
                .and_then(|id| self.active.get(&id))
                .is_some_and(|p| p.hash == *hash)
                || self.pending.as_ref() == Some(hash)
            {
                return Ok(json!({"duplicate":true}));
            }
            stop = self.bgm.take();
            if let Some(id) = stop {
                self.active.remove(&id);
            }
            self.pending = Some(hash.clone());
        }
        if !running {
            return Ok(json!({"permission_pending":true,"pending":kind=="bgm","stop":stop}));
        }
        if kind == "se" && self.active.values().filter(|p| p.kind == "se").count() >= 5 {
            return Ok(json!({"dropped":true}));
        }
        if kind == "bgm" {
            self.pending = None;
        }
        self.serial = self
            .serial
            .checked_add(1)
            .filter(|n| *n <= 9_007_199_254_740_991)
            .ok_or("Audio request generation exhausted")?;
        let id = self.serial;
        self.active.insert(
            id,
            Playback {
                kind: kind.to_owned(),
                hash: hash.clone(),
            },
        );
        if kind == "bgm" {
            self.bgm = Some(id);
        }
        Ok(json!({"id":id,"epoch":self.epoch,"volume":volume,"stop":stop}))
    }
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        let id = a[0].as_u64().unwrap_or_default();
        match method {
            "begin" => self.begin(
                a[0].as_str().ok_or("Invalid audio category")?,
                &a[1],
                a[2] == true,
            ),
            "volume" => {
                let kind = a[0].as_str().ok_or("Invalid audio volume")?;
                let volume = a[1]
                    .as_f64()
                    .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
                    .ok_or("Invalid audio volume")?;
                *self.volumes.get_mut(kind).ok_or("Invalid audio volume")? = volume;
                Ok(json!(volume))
            }
            "transition" => {
                self.epoch = self
                    .epoch
                    .checked_add(1)
                    .filter(|n| *n <= 9_007_199_254_740_991)
                    .ok_or("Audio epoch exhausted")?;
                let next_bgm = &a[0];
                let silence = a[1] == true;
                if silence || (!next_bgm.is_null() && self.pending.as_ref() != Some(next_bgm)) {
                    self.pending = None;
                }
                Ok(json!(
                    self.active
                        .iter()
                        .filter(|(_, p)| {
                            p.kind != "bgm"
                                || silence
                                || (!next_bgm.is_null() && p.hash != *next_bgm)
                        })
                        .map(|(id, _)| *id)
                        .collect::<Vec<_>>()
                ))
            }
            "current" => {
                Ok(json!(self.active.get(&id).is_some_and(
                    |p| p.kind == "bgm" || a[1].as_u64() == Some(self.epoch)
                )))
            }
            "stop" => {
                self.active.remove(&id);
                if self.bgm == Some(id) {
                    self.bgm = None;
                }
                Ok(Value::Null)
            }
            "clearPending" => {
                self.pending = None;
                Ok(Value::Null)
            }
            _ => Err("Unknown audio playback operation"),
        }
    }
}
