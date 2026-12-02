use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SAFE: u64 = 9_007_199_254_740_991;
#[derive(Default)]
pub struct Runtime {
    index: BTreeMap<String, u64>,
    serial: u64,
    pending: Option<Value>,
    activating: bool,
    last_activation: u64,
    json_owns_transition: bool,
    activation_transition_issued: bool,
}
pub fn index_names(value: &Value) -> Result<Vec<String>, &'static str> {
    let scenes = value["scenes"].as_array().ok_or("invalid Scene index")?;
    let mut names = BTreeSet::new();
    let mut ordered = Vec::new();
    for entry in scenes {
        let name = entry["scene_name"].as_str().ok_or("invalid Scene name")?;
        if name == "scene_index"
            || !name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || !name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            || !names.insert(name.to_owned())
        {
            return Err("invalid Scene name");
        }
        ordered.push(name.to_owned());
    }
    Ok(ordered)
}
impl Runtime {
    pub fn call(&mut self, method: &str, a: &Value) -> Result<Value, &'static str> {
        match method {
            "loading" => Ok(json!(self.pending.is_some())),
            "activating" => Ok(json!(self.activating)),
            "jsonOwnsTransition" => Ok(json!(self.json_owns_transition)),
            "setJsonOwnsTransition" => {
                self.json_owns_transition = a[0] == true;
                Ok(Value::Null)
            }
            "index" => Ok(json!(self.index.iter().collect::<Vec<_>>())),
            "indexNames" => {
                if self.pending.is_some() {
                    return Err("Scene transition pending");
                }
                Ok(json!(index_names(&a[0])?))
            }
            "setIndex" => self.set_index(&a[0], &a[1]),
            "beginTransition" => self.begin_transition(a),
            "isPending" => Ok(json!(self.pending.as_ref() == Some(&a[0]))),
            "finishTransition" => {
                if self.pending.as_ref() != Some(&a[0]) {
                    return Err("stale Scene completion");
                }
                self.pending = None;
                Ok(Value::Null)
            }
            "beginActivation" => {
                let id = a[0]
                    .as_u64()
                    .filter(|id| *id <= MAX_SAFE)
                    .ok_or("重複したScene操作です")?;
                if self.activating || id <= self.last_activation {
                    return Err("重複したScene操作です");
                }
                self.last_activation = id;
                self.activating = true;
                self.activation_transition_issued = false;
                Ok(Value::Null)
            }
            "finishActivation" => {
                self.activating = false;
                Ok(Value::Null)
            }
            "condition" => {
                if !a[0].as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 128
                        && s.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_')
                }) || a[1] != true
                {
                    return Err("invalid condition binding");
                }
                Ok(Value::Null)
            }
            "bindingKey" => {
                let scene = &a[0];
                let reference = a[1]
                    .as_str()
                    .ok_or("実Sceneに存在するButtonだけを登録できます")?;
                if a[2] != true
                    || reference
                        .strip_prefix("ui.button.")
                        .is_none_or(|name| scene["assets"]["ui"]["button"].get(name).is_none())
                {
                    return Err("実Sceneに存在するButtonだけを登録できます");
                }
                let id = self
                    .index
                    .get(scene["scene"].as_str().unwrap_or_default())
                    .ok_or("SceneIDが未登録です")?;
                Ok(json!(format!("{id}/{reference}")))
            }
            _ => Err("Unknown Scene runtime operation"),
        }
    }
    fn set_index(&mut self, index: &Value, hashes: &Value) -> Result<Value, &'static str> {
        if self.pending.is_some() {
            return Err("Scene transition pending");
        }
        let names = index_names(index)?;
        let mut staged = BTreeMap::new();
        let mut ids = BTreeSet::new();
        for (i, name) in names.into_iter().enumerate() {
            // SceneID is the first 48 bits of SHA-256(name), interpreted big endian.
            let prefix = hashes[&name]
                .as_str()
                .and_then(|h| h.get(..12))
                .ok_or("invalid SceneID")?;
            let id = u64::from_str_radix(prefix, 16).map_err(|_| "invalid SceneID")?;
            if id == 0 || index["scenes"][i]["scene_id"].as_u64() != Some(id) || !ids.insert(id) {
                return Err("invalid SceneID");
            }
            staged.insert(name, id);
        }
        self.index = staged;
        Ok(Value::Null)
    }
    fn begin_transition(&mut self, a: &Value) -> Result<Value, &'static str> {
        if self.json_owns_transition {
            return Err("この入力の遷移先はScene JSONで指定されています");
        }
        if self.activating && self.activation_transition_issued {
            return Err("同じ入力から複数の画面遷移はできません");
        }
        if self.pending.is_some() {
            return Err("画面の読み込み中です");
        }
        let name = a[0]
            .as_str()
            .filter(|name| self.index.contains_key(*name))
            .ok_or("遷移先のSceneが登録されていません")?;
        let generation = a[2]
            .as_u64()
            .filter(|v| *v <= MAX_SAFE)
            .ok_or("invalid Scene generation")?;
        self.serial = self
            .serial
            .checked_add(1)
            .filter(|v| *v <= MAX_SAFE)
            .ok_or("invalid Scene generation")?;
        if self.activating {
            self.activation_transition_issued = true;
        }
        let ticket =
            json!({"request":self.serial,"version":a[1],"generation":generation,"name":name});
        self.pending = Some(ticket.clone());
        Ok(ticket)
    }
}
