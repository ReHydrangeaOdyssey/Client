//! Release expectations identify Client-managed data independently of the Client build version.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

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
                _ => None,
            }
        };
        if reserved_kind.is_some_and(|kind| kind != entry.kind) {
            return Err("invalid_auxiliary_kind".into());
        }
        if entry.size_bytes == 0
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
            _ => return Err("unsupported_kind".into()),
        }
    }
    Ok(manifest)
}

pub fn quest_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/quest/")
        .and_then(|path| path.strip_suffix(".json"))
        .ok_or("invalid_quest_path")?;
    crate::serialization::json::canonical_u32(id)
}

#[derive(Default, Serialize)]
pub struct Sources {
    pub tactics: BTreeMap<u32, crate::assets::tactics_source::TacticsSource>,
    pub abilities: BTreeMap<u32, crate::assets::ability_source::AbilitySource>,
    pub gacha_tables: BTreeMap<String, crate::assets::gacha_source::Table>,
    pub gacha_blockers: BTreeMap<String, BTreeSet<String>>,
    pub formations: BTreeMap<u32, crate::assets::formation_source::Formation>,
    pub formation_fingerprint_sha256: Option<String>,
    pub characters: BTreeMap<u32, crate::assets::character_source::CharacterSource>,
    pub skills: BTreeMap<u32, crate::assets::master_source::SkillSource>,
    pub quest_enemies: BTreeMap<u32, BTreeMap<String, crate::quest::data::EnemyData>>,
    #[serde(skip)]
    pub quest_waves: BTreeMap<u32, Vec<crate::quest::runtime::placement::Placement>>,
    pub quest_blockers: BTreeMap<u32, BTreeSet<String>>,
    pub items: BTreeMap<String, crate::quest::data::OfflineItem>,
    pub rewards: BTreeMap<String, Vec<crate::quest::data::Reward>>,
    #[serde(skip)]
    pub quest_reward_paths: BTreeMap<String, String>,
    pub quest_paths: BTreeMap<u32, String>,
    pub blockers: BTreeSet<String>,
}

pub fn sources(manifest: &Manifest, files: &BTreeMap<String, String>) -> Result<Sources, String> {
    let declared: BTreeSet<_> = manifest
        .files
        .iter()
        .filter(|entry| entry.kind != "fallback_asset")
        .map(|entry| &entry.path)
        .collect();
    if files.keys().any(|path| !declared.contains(path)) {
        return Err("file_set_mismatch".into());
    }
    let mut result = Sources::default();
    let mut kinds = BTreeSet::new();
    for entry in &manifest.files {
        // Binary images are checked at the byte/decoder boundary, outside the text catalog.
        if entry.kind == "fallback_asset" {
            continue;
        }
        let Some(text) = files.get(&entry.path) else {
            match entry.kind.as_str() {
                "quest_json" => {
                    let id = quest_id(&entry.path)?;
                    result.quest_paths.insert(id, entry.path.clone());
                    result
                        .quest_blockers
                        .entry(id)
                        .or_default()
                        .insert("unavailable_quest_definition".into());
                }
                "quest_metadata_json" => {
                    let id = quest_metadata_id(&entry.path)?;
                    result
                        .quest_blockers
                        .entry(id)
                        .or_default()
                        .insert("unavailable_quest_metadata".into());
                }
                "gacha_json" => {
                    result
                        .gacha_blockers
                        .entry(entry.path.clone())
                        .or_default()
                        .insert("unavailable_gacha_table".into());
                }
                _ => return Err("missing_file".into()),
            }
            continue;
        };
        kinds.insert(entry.kind.as_str());
        parse_source(&mut result, entry, text)?;
    }
    for required in [
        "character_csv",
        "skill_csv",
        "ability_csv",
        "tactics_csv",
        "formation_csv",
        "quest_json",
        "quest_rewards_json",
        "offline_item_csv",
    ] {
        if !kinds.contains(required) {
            result.blockers.insert(format!("missing_{required}"));
        }
    }
    validate_references(&mut result, files)?;
    for entry in &manifest.files {
        let ids = match entry.kind.as_str() {
            "character_quest_display_json" => result.characters.keys().copied().collect(),
            "skill_quest_display_json" => result.skills.keys().copied().collect(),
            _ => continue,
        };
        validate_display_dictionary(entry, &files[&entry.path], &ids)?;
    }
    // Source validation cannot supply the still-unconfirmed battle conversion inputs.
    result
        .blockers
        .insert("battle_master_conversion_unavailable".into());
    Ok(result)
}

fn parse_source(result: &mut Sources, entry: &Entry, text: &str) -> Result<(), String> {
    match entry.kind.as_str() {
        "quest_metadata_json" => {
            let id = quest_metadata_id(&entry.path)?;
            if let Err(error) = validate_quest_metadata(id, text) {
                result
                    .quest_blockers
                    .entry(id)
                    .or_default()
                    .insert(format!("invalid_quest_metadata:{error}"));
            }
        }
        "character_quest_display_json" | "skill_quest_display_json" => {}
        "scene_json" => {
            let name = entry
                .path
                .strip_prefix("./assets/scene/")
                .and_then(|p| p.strip_suffix(".json"))
                .ok_or("invalid_scene_path")?;
            crate::ui::scene::Scene::parse(text, name)?;
        }
        "display_dictionary" => {
            let values: BTreeMap<String, u32> = crate::serialization::json::parse(text)?;
            for id in values.keys() {
                crate::serialization::json::canonical_u32(id)?;
            }
        }
        "gacha_json" => match crate::serialization::json::parse(text) {
            Ok(table) => {
                result.gacha_tables.insert(entry.path.clone(), table);
            }
            Err(_) => {
                result
                    .gacha_blockers
                    .entry(entry.path.clone())
                    .or_default()
                    .insert("invalid_gacha_table".into());
            }
        },
        "formation_csv" => {
            result.formations = crate::assets::formation_source::parse(text)?;
            result.formation_fingerprint_sha256 = Some(entry.sha256.clone());
        }
        "character_csv" => result.characters = crate::assets::character_source::parse(text)?,
        "skill_csv" => {
            result.skills = crate::assets::master_source::parse_published_csv(text)?
                .into_iter()
                .map(|record| (record.id, record))
                .collect();
        }
        "ability_csv" => {
            result.abilities = crate::assets::ability_source::parse(text)?;
        }
        "tactics_csv" => {
            result.tactics = crate::assets::tactics_source::parse(text)?;
        }
        "offline_item_csv" => {
            result.items = crate::assets::offline_item_source::parse(text)?;
        }
        "quest_rewards_json" => {
            let catalog: crate::quest::data::RewardCatalog =
                crate::serialization::json::parse(text)?;
            for quest in catalog.quest_rewards.keys() {
                result
                    .quest_reward_paths
                    .insert(quest.clone(), entry.path.clone());
            }
            extend_unique(&mut result.rewards, catalog.quest_rewards)?;
        }
        "quest_json" => {
            result
                .quest_paths
                .insert(quest_id(&entry.path)?, entry.path.clone());
        }
        _ => return Err("unsupported_kind".into()),
    }
    Ok(())
}

fn quest_metadata_id(path: &str) -> Result<u32, String> {
    let id = path
        .strip_prefix("./assets/data/quest_metadata/")
        .and_then(|name| name.strip_suffix(".json"))
        .ok_or("invalid_quest_metadata_path")?;
    crate::serialization::json::canonical_u32(id)
}

fn metadata_matches_definition(metadata: &str, definition: &str) -> Result<bool, String> {
    use serde_json::Value;
    let metadata: Value = crate::serialization::json::parse(metadata)?;
    let definition: Value = crate::serialization::json::parse(definition)?;
    let same_keys = |left: &Value, right: &Value| {
        left.as_object()
            .zip(right.as_object())
            .is_some_and(|(a, b)| a.len() == b.len() && a.keys().all(|key| b.contains_key(key)))
    };
    if !same_keys(&metadata["enemy_metadata"], &definition["enemy_status"]) {
        return Ok(false);
    }
    let waves = metadata["waves"]
        .as_object()
        .ok_or("invalid_metadata_waves")?;
    let source = definition.as_object().ok_or("invalid_quest_definition")?;
    if waves.len() != source.keys().filter(|key| key.starts_with("wave")).count() {
        return Ok(false);
    }
    Ok(waves.iter().all(|(key, wave)| {
        let placement = &definition[key]["placement"];
        match wave["mode"].as_str() {
            Some("fixed") if placement["mode"] == "fixed" => {
                same_keys(&wave["slots"], &placement["slots"])
            }
            Some("auto") if placement["mode"] == "auto" => wave["candidates"]
                .as_array()
                .zip(placement["candidates"].as_array())
                .is_some_and(|(a, b)| a.len() == b.len()),
            _ => false,
        }
    }))
}

fn validate_quest_metadata(id: u32, text: &str) -> Result<(), String> {
    use serde_json::Value;
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Metadata {
        schema_version: u32,
        quest_id: u32,
        enemy_metadata: BTreeMap<String, Enemy>,
        waves: BTreeMap<String, Placement>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Enemy {
        objecttype: u32,
        animationeffect: Value,
    }
    #[derive(Deserialize)]
    #[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
    enum Placement {
        Fixed { slots: BTreeMap<String, Slot> },
        Auto { candidates: Vec<Slot> },
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Slot {
        bosstype: Value,
    }
    let data: Metadata = crate::serialization::json::parse(text)?;
    if data.schema_version != 1 || data.quest_id != id {
        return Err("invalid_quest_metadata_identity".into());
    }
    for (key, enemy) in data.enemy_metadata {
        crate::serialization::json::canonical_u32(&key)?;
        let effect = enemy.animationeffect;
        if enemy.objecttype > 2
            || !(effect.is_null() || effect.as_i64().is_some_and(|v| i32::try_from(v).is_ok()))
        {
            return Err("invalid_enemy_metadata".into());
        }
    }
    for (key, placement) in data.waves {
        let wave = key.strip_prefix("wave").ok_or("invalid_metadata_wave")?;
        if crate::serialization::json::canonical_u32(wave)? == 0 {
            return Err("invalid_metadata_wave".into());
        }
        let slots = match placement {
            Placement::Fixed { slots } => {
                for key in slots.keys() {
                    crate::serialization::json::canonical_u32(key)?;
                }
                slots.into_values().collect::<Vec<_>>()
            }
            Placement::Auto { candidates } => candidates,
        };
        if slots
            .iter()
            .any(|slot| !slot.bosstype.is_null() && !matches!(slot.bosstype.as_u64(), Some(0..=3)))
        {
            return Err("invalid_placement_metadata".into());
        }
    }
    Ok(())
}

fn validate_display_dictionary(
    entry: &Entry,
    text: &str,
    ids: &BTreeSet<u32>,
) -> Result<(), String> {
    let skill = entry.kind == "skill_quest_display_json";
    let (section, fields): (&str, &[&str]) = if skill {
        ("skills", &["voice", "skillcost"])
    } else {
        ("characters", &["animationeffect"])
    };
    let document: serde_json::Value = crate::serialization::json::parse(text)?;
    let root = document.as_object().ok_or("invalid_display_dictionary")?;
    let records = document[section]
        .as_object()
        .ok_or("invalid_display_dictionary")?;
    if root.len() != 2 || document["schema_version"].as_u64() != Some(1) {
        return Err("invalid_display_dictionary".into());
    }
    for (id, record) in records {
        let id = crate::serialization::json::canonical_u32(id)?;
        if (skill && id == 0) || !ids.contains(&id) {
            return Err("invalid_display_reference".into());
        }
        let record = record.as_object().ok_or("invalid_display_record")?;
        if record.len() != fields.len()
            || !fields.iter().all(|field| {
                record.get(*field).is_some_and(|value| {
                    value.is_null()
                        || value
                            .as_i64()
                            .and_then(|v| i32::try_from(v).ok())
                            .is_some_and(|v| !skill || v >= 0)
                })
            })
        {
            return Err("invalid_display_record".into());
        }
    }
    Ok(())
}

fn extend_unique<T>(
    target: &mut BTreeMap<String, T>,
    source: BTreeMap<String, T>,
) -> Result<(), String> {
    for (id, value) in source {
        crate::serialization::json::canonical_u32(&id)?;
        if target.insert(id, value).is_some() {
            return Err("duplicate_catalog_id".into());
        }
    }
    Ok(())
}

fn validate_references(
    result: &mut Sources,
    files: &BTreeMap<String, String>,
) -> Result<(), String> {
    let character_ids = result.characters.keys().copied().collect();
    for (path, table) in &result.gacha_tables {
        let (kind, id) = crate::assets::gacha_source::identity(path)?;
        let mut blockers = table
            .validate(&character_ids)
            .unwrap_or_else(|error| BTreeSet::from([error]));
        let (item, _) = kind.cost(1)?;
        if !result.items.contains_key(&item.to_string()) {
            blockers.insert(format!("missing_offline_item:{item}"));
        }
        if id != 0 {
            blockers.insert("not_in_scope:gacha_nonpermanent_operation".into());
        }
        result.gacha_blockers.insert(path.clone(), blockers);
    }
    for kind in ["rare", "normal"] {
        let path = format!("./assets/gacha/gacha_{kind}_0.json");
        if !result.gacha_blockers.contains_key(&path) {
            result
                .gacha_blockers
                .entry(path)
                .or_default()
                .insert("missing_gacha_table".into());
        }
    }
    for character in result.characters.values() {
        if character
            .loadout
            .skill_ids()
            .iter()
            .any(|id| !result.skills.contains_key(id))
        {
            return Err("invalid_reference: Character Skill/UF".into());
        }
        if character
            .loadout
            .tactics_ids()
            .iter()
            .any(|id| !result.tactics.contains_key(id))
        {
            return Err("invalid_reference: Character Tactics".into());
        }
    }
    let skill_ids = result.skills.keys().copied().collect();
    let item_ids = result
        .items
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    for (key, rewards) in &result.rewards {
        let id = crate::serialization::json::canonical_u32(key)?;
        if !result.quest_paths.contains_key(&id) {
            return Err("unknown QuestID in rewards".into());
        }
        if rewards.iter().any(|reward| {
            reward.item_id == 0
                || !(1..=crate::quest::data::MAX_OFFLINE_AMOUNT).contains(&reward.count)
                || !item_ids.contains(&reward.item_id)
        }) {
            result
                .quest_blockers
                .entry(id)
                .or_default()
                .insert("invalid_offline_reward".into());
        }
    }
    for (id, path) in &result.quest_paths {
        let mut blockers = result.quest_blockers.remove(id).unwrap_or_default();
        let Some(text) = files.get(path) else {
            result.quest_blockers.insert(*id, blockers);
            continue;
        };
        let definition = match crate::quest::definition(text, &item_ids) {
            Ok(definition) => definition,
            Err(error) => {
                blockers.insert(format!("invalid_quest_definition:{error}"));
                result.quest_blockers.insert(*id, blockers);
                continue;
            }
        };
        let metadata_path = format!("./assets/data/quest_metadata/{id}.json");
        match files.get(&metadata_path) {
            None => {
                if !blockers.contains("unavailable_quest_metadata") {
                    blockers.insert("missing_quest_metadata".into());
                }
            }
            Some(metadata)
                if !blockers
                    .iter()
                    .any(|reason| reason.starts_with("invalid_quest_metadata:"))
                    && !metadata_matches_definition(metadata, text)? =>
            {
                blockers.insert("quest_metadata_definition_mismatch".into());
            }
            Some(_) => {}
        }
        for (enemy_id, enemy) in &definition.enemy_status {
            if !enemy.skill1.resolved(&skill_ids) || !enemy.skill2.resolved(&skill_ids) {
                blockers.insert(format!("unresolved_enemy_skill:{enemy_id}"));
            }
        }
        result.quest_enemies.insert(*id, definition.enemy_status);
        result.quest_waves.insert(*id, definition.waves);
        if !result.rewards.contains_key(&id.to_string()) {
            blockers.insert("missing_quest_rewards".into());
            result.blockers.insert(format!("missing_rewards:{id}"));
        }
        result.quest_blockers.insert(*id, blockers);
    }
    result.rewards.retain(|key, _| {
        key.parse::<u32>()
            .ok()
            .and_then(|id| result.quest_blockers.get(&id))
            .is_none_or(|reasons| !reasons.contains("invalid_offline_reward"))
    });
    Ok(())
}
