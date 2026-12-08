use crate::assets::{character_source, skill_quest_logic};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MANIFEST_SCHEMA_VERSION: u8 = 1;
const SHA256_HEX_LENGTH: usize = 64;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u8,
    pub files: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub path: String,
    pub kind: String,
    pub size_bytes: u64,
    pub sha256: String,
}

pub fn manifest(text: &str) -> Result<Manifest, String> {
    let manifest: Manifest = crate::serialization::json::parse(text)?;
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION || manifest.files.is_empty() {
        return Err("invalid_manifest".into());
    }
    let mut previous: Option<&str> = None;
    let mut masters = BTreeSet::new();
    for entry in &manifest.files {
        let path = entry.path.strip_prefix("./assets/").ok_or("invalid_path")?;
        if character_source::local_collection_path(path) {
            return Err("local_character_collection_in_distribution".into());
        }
        if path.is_empty()
            || path.chars().any(char::is_control)
            || path.contains(['\\', ':', '?', '#', '%'])
            || path
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
            || previous.is_some_and(|value| value >= entry.path.as_str())
        {
            return Err("invalid_path_or_order".into());
        }
        previous = Some(&entry.path);
        let reserved_kind = if path.starts_with("data/quest_metadata/") {
            Some("quest_metadata_json")
        } else {
            match path {
                "data/character/character_quest_display.json" => {
                    Some("character_quest_display_json")
                }
                "data/skill/skill_quest_display.json" => Some("skill_quest_display_json"),
                "data/skill/skill_quest_logic.json" => Some(skill_quest_logic::KIND),
                _ => None,
            }
        };
        if reserved_kind.is_some_and(|kind| kind != entry.kind) {
            return Err("invalid_auxiliary_kind".into());
        }
        if (entry.size_bytes == 0 && entry.kind != "repository_data")
            || entry.size_bytes > MAX_SAFE_INTEGER
            || entry.sha256.len() != SHA256_HEX_LENGTH
            || !entry
                .sha256
                .bytes()
                .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
        {
            return Err("invalid_size_or_hash".into());
        }
        match entry.kind.as_str() {
            "scene_json" => {
                let name = path
                    .strip_prefix("scene/")
                    .and_then(|p| p.strip_suffix(".json"))
                    .ok_or("invalid_scene_path")?;
                if name == "scene_index"
                    || name.contains('/')
                    || name.is_empty()
                    || !name
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                    || !name.as_bytes()[0].is_ascii_lowercase()
                {
                    return Err("invalid_scene_path".into());
                }
            }
            "fallback_asset" => {
                if !path.starts_with("fallback_assets/")
                    || !path.ends_with(".png") && !path.ends_with(".jpg")
                {
                    return Err("unsupported_fallback_path_or_format".into());
                }
            }
            "display_dictionary" => {
                if !path.ends_with(".json")
                    || [
                        "scene/",
                        "data/",
                        "quest/",
                        "gacha/",
                        "fallback_assets/",
                        "dict/",
                    ]
                    .iter()
                    .any(|prefix| path.starts_with(prefix))
                {
                    return Err("invalid_display_dictionary_path".into());
                }
            }
            "formation_csv" => {
                if entry.path != "./assets/data/formation/formation.csv"
                    || !masters.insert(&entry.kind)
                {
                    return Err("invalid_formation_path_or_duplicate".into());
                }
            }
            "character_csv" | "skill_csv" | "ability_csv" | "tactics_csv" | "offline_item_csv" => {
                if !path.starts_with("data/")
                    || !path.ends_with(".csv")
                    || !masters.insert(&entry.kind)
                    || (entry.kind != "offline_item_csv"
                        && entry.path
                            != format!(
                                "./assets/data/{0}/{0}_master.csv",
                                entry.kind.trim_end_matches("_csv")
                            ))
                {
                    return Err("invalid_master_path_or_duplicate_kind".into());
                }
            }
            "gacha_json" => {
                crate::assets::gacha_source::identity(&entry.path)?;
            }
            "quest_metadata_json" => {
                quest_metadata_id(&entry.path)?;
            }
            "character_quest_display_json" | "skill_quest_display_json" => {
                let domain = entry.kind.split('_').next().unwrap_or_default();
                if path != format!("data/{domain}/{domain}_quest_display.json") {
                    return Err("invalid_quest_display_path".into());
                }
            }
            skill_quest_logic::KIND if entry.path == skill_quest_logic::PATH => {}
            "quest_json" => {
                quest_id(&entry.path)?;
            }
            "quest_rewards_json" => {
                if !path.ends_with(".json")
                    || ["scene/", "master_data/", "fallback_assets/"]
                        .iter()
                        .any(|prefix| path.starts_with(prefix))
                {
                    return Err("invalid_catalog_path".into());
                }
            }
            "asset_dictionary"
                if [
                    "dict/png/assets_dict.json",
                    "dict/jpg/assets_dict.json",
                    "dict/hca/assets_dict.json",
                    "dict/usm/assets_dict.json",
                    "dict/plist/assets_dict.json",
                    "dict/exportjson/assets_dict.json",
                ]
                .contains(&path) => {}
            "repository_data" if reserved_repository_path(path) => {}
            _ => return Err("unsupported_kind".into()),
        }
    }
    Ok(manifest)
}

fn reserved_repository_path(path: &str) -> bool {
    !path.starts_with("dict/generations/")
        && path != "dict/active.json"
        && !path.starts_with("fallback_assets/")
        && !path.starts_with("gacha/")
        && !path.starts_with("quest/")
        && (!path.starts_with("scene/") || path == "scene/scene_index.json")
        && !path.starts_with("dict/png/")
        && !path.starts_with("dict/jpg/")
        && !path.starts_with("dict/hca/")
        && !path.starts_with("dict/usm/")
        && !path.starts_with("dict/plist/")
        && !path.starts_with("dict/exportjson/")
}

pub fn quest_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/quest/")
        .and_then(|path| path.strip_suffix(".json"))
        .ok_or("invalid_quest_path")?;
    crate::serialization::json::canonical_u32(id)
}

pub(super) fn quest_metadata_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/data/quest_metadata/")
        .and_then(|name| name.strip_suffix(".json"))
        .ok_or("invalid_quest_metadata_path")?;
    crate::serialization::json::canonical_u32(id)
}
