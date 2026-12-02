//! GameAssets is an independent distribution, never a Client build version.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const SKILL_PATH: &str = "./assets/data/skill_master.csv";
const MAX_ATTRIBUTE: u8 = 3;
const MAX_SPEED: u8 = 32;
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
            "formation_csv" => {
                if entry.path != "./assets/formation/formation.csv" || !masters.insert(&entry.kind)
                {
                    return Err("invalid_formation_path_or_duplicate".into());
                }
            }
            "character_csv" | "skill_csv" | "ability_csv" | "tactics_csv" | "offline_item_csv" => {
                if !path.starts_with("data/")
                    || !path.ends_with(".csv")
                    || !masters.insert(&entry.kind)
                    || (entry.kind == "skill_csv" && entry.path != SKILL_PATH)
                {
                    return Err("invalid_master_path_or_duplicate_kind".into());
                }
            }
            "gacha_json" => {
                crate::assets::gacha_source::identity(&entry.path)?;
            }
            "quest_json" => {
                quest_id(&entry.path)?;
            }
            "enemy_json" | "quest_rewards_json" => {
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
    pub enemies: BTreeMap<String, crate::quest::data::EnemyData>,
    pub items: BTreeMap<String, crate::quest::data::OfflineItem>,
    pub rewards: BTreeMap<String, Vec<crate::quest::data::Reward>>,
    pub quest_paths: BTreeMap<u32, String>,
    pub blockers: BTreeSet<String>,
}

pub fn sources(manifest: &Manifest, files: &BTreeMap<String, String>) -> Result<Sources, String> {
    if files.len() != manifest.files.len() {
        return Err("file_set_mismatch".into());
    }
    let mut result = Sources::default();
    let mut kinds = BTreeSet::new();
    for entry in &manifest.files {
        let text = files.get(&entry.path).ok_or("missing_file")?;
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
        "enemy_json",
        "quest_rewards_json",
        "offline_item_csv",
    ] {
        if !kinds.contains(required) {
            result.blockers.insert(format!("missing_{required}"));
        }
    }
    validate_references(&mut result, files)?;
    // Source validation cannot supply the still-unconfirmed battle conversion inputs.
    result
        .blockers
        .insert("battle_master_conversion_unavailable".into());
    Ok(result)
}

fn parse_source(result: &mut Sources, entry: &Entry, text: &str) -> Result<(), String> {
    match entry.kind.as_str() {
        "gacha_json" => {
            result
                .gacha_tables
                .insert(entry.path.clone(), crate::serialization::json::parse(text)?);
        }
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
            result
                .blockers
                .insert("tactics_battle_conversion_unavailable".into());
        }
        "enemy_json" => {
            let catalog: crate::quest::data::EnemyCatalog =
                crate::serialization::json::parse(text)?;
            extend_unique(&mut result.enemies, catalog.enemies)?;
        }
        "offline_item_csv" => {
            result.items = crate::assets::offline_item_source::parse(text)?;
        }
        "quest_rewards_json" => {
            let catalog: crate::quest::data::RewardCatalog =
                crate::serialization::json::parse(text)?;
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
        let mut blockers = table.validate(&character_ids)?;
        if crate::assets::gacha_source::identity(path)?.1 != 0 {
            blockers.insert("blocked_spec:gacha_nonpermanent_operation".into());
        }
        result.gacha_blockers.insert(path.clone(), blockers);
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
    for enemy in result.enemies.values() {
        if enemy.hp == 0
            || enemy.attribute > MAX_ATTRIBUTE
            || enemy.speed > MAX_SPEED
            || !result.characters.contains_key(&enemy.character_id)
            || enemy
                .skill_ids
                .iter()
                .any(|id| !result.skills.contains_key(id))
        {
            return Err("invalid_reference_or_value: Enemy".into());
        }
        if enemy
            .ability_ids
            .iter()
            .any(|id| !result.abilities.contains_key(id))
        {
            return Err("invalid_reference: Enemy Ability".into());
        }
        if !enemy.ability_ids.is_empty() {
            result
                .blockers
                .insert("ability_runtime_conversion_unavailable".into());
        }
    }
    let enemy_ids = result
        .enemies
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    let item_ids = result
        .items
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    for (id, path) in &result.quest_paths {
        crate::quest::definition(
            files.get(path).ok_or("missing_quest")?,
            &enemy_ids,
            &item_ids,
        )?;
        if !result.rewards.contains_key(&id.to_string()) {
            result.blockers.insert(format!("missing_rewards:{id}"));
        }
    }
    crate::quest::data::RewardCatalog {
        quest_rewards: result.rewards.clone(),
    }
    .validate(&result.quest_paths.keys().copied().collect(), &item_ids)
}
