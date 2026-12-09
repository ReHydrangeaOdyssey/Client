use serde_json::{Value, json};
use std::collections::BTreeSet;

const SETTINGS: [&str; 6] = [
    "settings/config_cfg_override.yaml",
    "config.cnf",
    "settings/quest_start.json",
    "settings/audio_volumes.json",
    "settings/character_display_selections.json",
    "settings/enemy_display_selections.json",
];

fn user_asset(path: &str, allowed: &BTreeSet<String>) -> bool {
    path.starts_with("assets/")
        && allowed.contains(path)
        && ![
            "assets/scene/",
            "assets/data/",
            "assets/dict/",
            "assets/fallback_assets/",
            "assets/quest/",
            "assets/gacha/",
            "assets/formation/",
            "assets/master_data/",
            "assets/.scene_generated/",
            "assets/.versions/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}
pub(super) fn category(path: &str, allowed: &BTreeSet<String>) -> Option<&'static str> {
    if let Some((id, name)) = path
        .strip_prefix("cache/temp/user_import/")
        .and_then(|relative| relative.split_once('/'))
        && crate::serialization::json::canonical_u64(id).is_some_and(|value| value > 0)
    {
        return (name == "payload" && allowed.contains(path)).then_some("queued_imports");
    }
    if path == "settings/quest_party.json" {
        Some("party")
    } else if path == ".cache/quest.json" {
        Some("checkpoint")
    } else if SETTINGS.contains(&path) {
        Some("settings")
    } else if path.starts_with("cache/") && !path.starts_with("cache/game_assets/") {
        Some("cache")
    } else if user_asset(path, allowed) {
        Some("assets")
    } else {
        None
    }
}
pub fn file_category(path: &str, allowed: &Value) -> Result<Value, &'static str> {
    if !safe_deletion_path(path) {
        return Err("Unsafe deletion path");
    }
    let allowed = parse_asset_allowlist(allowed)?;
    Ok(json!(category(path, &allowed)))
}

pub(super) fn safe_deletion_path(path: &str) -> bool {
    crate::assets::browser_policy::local_path(path) && !path.chars().any(char::is_control)
}

pub(super) fn parse_asset_allowlist(allowed: &Value) -> Result<BTreeSet<String>, &'static str> {
    serde_json::from_value(allowed.clone()).map_err(|_| "Invalid asset allowlist")
}
