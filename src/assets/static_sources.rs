use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const SCENE_DIRECTORY: &str = "assets/scene/";
const INDEX: &str = "assets/scene/scene_index.json";
const TITLE: &str = "assets/scene/title.json";

fn distributed_scene_name(path: &str) -> Option<&str> {
    path.strip_prefix(SCENE_DIRECTORY)?.strip_suffix(".json")
}

fn failure(kind: &str, path: &str, diagnostic: &str) -> Value {
    json!({"ok":false,"dataType":kind,"path":path,"error":diagnostic})
}

#[derive(Default)]
pub struct StaticSources {
    files: BTreeSet<String>,
    decoded: BTreeMap<String, Value>,
    title_validated: bool,
}
impl StaticSources {
    pub fn declare_missing_scene(&mut self, path: &str) {
        if distributed_scene_name(path).is_some() {
            self.files.insert(path.to_owned());
            self.decoded.remove(path);
            if path == TITLE {
                self.title_validated = false;
            }
        }
    }
    pub fn insert(&mut self, path: &str, bytes: &[u8]) -> Value {
        self.files.insert(path.to_owned());
        if !path.ends_with(".json") && !path.ends_with(".webmanifest") {
            return json!({"ok":true});
        }
        let Ok(text) = std::str::from_utf8(bytes) else {
            return failure("static", path, "invalid_json_or_encoding");
        };
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let Ok(value) = crate::serialization::json::parse_value(text) else {
            return failure("static", path, "invalid_json_or_encoding");
        };
        if let Some(name) = distributed_scene_name(path)
            && path != INDEX
        {
            if let Err(error) = crate::ui::scene::Scene::from_json_value(value, name) {
                return failure("scene", path, &error);
            }
            if path == TITLE {
                self.title_validated = true;
            }
        } else {
            self.decoded.insert(path.to_owned(), value);
        }
        json!({"ok":true})
    }
    pub fn finish(&self) -> Value {
        let Some(config) = self.decoded.get("runtime_config.json") else {
            return failure("static", "runtime_config.json", "missing_required_file");
        };
        let Some(index) = self.decoded.get(INDEX) else {
            return failure("scene", INDEX, "missing_required_file");
        };
        let invalid_source = match self.decoded.get("game_assets_source.json") {
            Some(value) => super::release_source::validate_source(value).is_err(),
            None => config["game_assets"] == true,
        };
        if invalid_source {
            return failure(
                "static",
                "game_assets_source.json",
                "invalid_release_source",
            );
        }
        self.validate_scene_index(config, index)
    }

    fn validate_scene_index(&self, config: &Value, index: &Value) -> Value {
        let Some(scenes) = index["scenes"]
            .as_array()
            .filter(|scenes| scenes.iter().all(|s| s["scene_name"].is_string()))
        else {
            return failure("scene", INDEX, "invalid_scene_index");
        };
        let scene_count = self
            .files
            .iter()
            .filter(|path| path.starts_with(SCENE_DIRECTORY) && path.as_str() != INDEX)
            .count();
        if scene_count != scenes.len()
            || scenes.iter().any(|s| {
                !self.files.contains(&format!(
                    "{SCENE_DIRECTORY}{}.json",
                    s["scene_name"].as_str().unwrap_or_default()
                ))
            })
            || config["entry_scene"] != "title"
            || !scenes.iter().any(|s| s["scene_name"] == "title")
            || !self.title_validated
        {
            return failure("scene", "runtime_config.json", "unresolved_scene");
        }
        json!({"ok":true,"value":index})
    }
}
