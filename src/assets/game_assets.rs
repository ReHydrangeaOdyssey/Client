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
        let folded_path = path.to_ascii_lowercase();
        if folded_path == "memorial/json/collection"
            || folded_path.starts_with("memorial/json/collection/")
        {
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
                "data/skill/skill_quest_logic.json" => Some(super::skill_quest_logic::KIND),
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
            super::skill_quest_logic::KIND if entry.path == super::skill_quest_logic::PATH => {}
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

#[derive(Default, Serialize)]
pub struct Sources {
    pub tactics: BTreeMap<u32, crate::assets::tactics_source::TacticsSource>,
    pub abilities: BTreeMap<u32, crate::assets::ability_source::AbilitySource>,
    #[serde(skip)]
    pub ability_battle_values: BTreeMap<u32, crate::assets::ability_source::BattleValues>,
    pub gacha_tables: BTreeMap<String, crate::assets::gacha_source::Table>,
    #[serde(skip)]
    pub gacha_table_fingerprints: BTreeMap<String, String>,
    pub gacha_blockers: BTreeMap<String, BTreeSet<String>>,
    pub formations: BTreeMap<u32, crate::assets::formation_source::Formation>,
    pub formation_fingerprint_sha256: Option<String>,
    pub characters: BTreeMap<u32, crate::assets::character_source::CharacterSource>,
    pub skills: BTreeMap<u32, crate::assets::master_source::SkillSource>,
    #[serde(skip)]
    pub skill_quest_logic: BTreeMap<u32, super::skill_quest_logic::CalculationInput>,
    #[serde(skip)]
    pub skill_quest_logic_fingerprint_sha256: Option<String>,
    #[serde(skip)]
    pub skill_battle_values: BTreeMap<u32, crate::assets::master_source::BattleValues>,
    #[serde(skip)]
    pub character_attack_effects: BTreeMap<u32, Option<i32>>,
    #[serde(skip)]
    pub skill_voices: BTreeMap<u32, Option<i32>>,
    pub quest_enemies: BTreeMap<u32, BTreeMap<String, crate::quest::data::EnemyData>>,
    #[serde(skip)]
    pub quest_metadata: BTreeMap<u32, crate::quest::metadata::Metadata>,
    #[serde(skip)]
    pub quest_waves: BTreeMap<u32, Vec<crate::quest::placement::Placement>>,
    pub quest_blockers: BTreeMap<u32, BTreeSet<String>>,
    pub items: BTreeMap<String, crate::quest::data::OfflineItem>,
    pub rewards: BTreeMap<String, Vec<crate::quest::data::Reward>>,
    #[serde(skip)]
    pub quest_reward_sources: BTreeMap<String, QuestRewardSource>,
    pub quest_paths: BTreeMap<u32, String>,
    pub blockers: BTreeSet<String>,
}

pub struct QuestRewardSource {
    pub path: String,
    pub sha256: String,
}

pub fn is_catalog_text(kind: &str) -> bool {
    !matches!(
        kind,
        "fallback_asset" | "repository_data" | "asset_dictionary"
    )
}

pub fn sources(manifest: &Manifest, files: &BTreeMap<String, String>) -> Result<Sources, String> {
    sources_with_invalid_text(manifest, files, &BTreeSet::new())
}

pub(super) fn sources_with_invalid_text(
    manifest: &Manifest,
    files: &BTreeMap<String, String>,
    invalid_text: &BTreeSet<String>,
) -> Result<Sources, String> {
    let declared: BTreeSet<_> = manifest
        .files
        .iter()
        .filter(|entry| is_catalog_text(&entry.kind))
        .map(|entry| &entry.path)
        .collect();
    if files
        .keys()
        .chain(invalid_text)
        .any(|path| !declared.contains(path))
    {
        return Err("file_set_mismatch".into());
    }
    let mut result = Sources::default();
    let mut kinds = BTreeSet::new();
    for entry in &manifest.files {
        // Binary images are checked at the byte/decoder boundary, outside the text catalog.
        if !is_catalog_text(&entry.kind) {
            continue;
        }
        if invalid_text.contains(&entry.path) {
            if entry.kind == "gacha_json" {
                result
                    .gacha_blockers
                    .entry(entry.path.clone())
                    .or_default()
                    .insert("invalid_gacha_table:invalid_utf8".into());
                continue;
            }
            let (id, reason) = match entry.kind.as_str() {
                "quest_json" => {
                    let id = quest_id(&entry.path)?;
                    result.quest_paths.insert(id, entry.path.clone());
                    (id, "invalid_quest_definition:invalid_utf8")
                }
                "quest_metadata_json" => (
                    quest_metadata_id(&entry.path)?,
                    "invalid_quest_metadata:invalid_utf8",
                ),
                _ => return Err(format!("{}: invalid_utf8", entry.path)),
            };
            kinds.insert(entry.kind.as_str());
            result
                .quest_blockers
                .entry(id)
                .or_default()
                .insert(reason.into());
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
        parse_source(&mut result, entry, text)
            .map_err(|error| format!("{}: {error}", entry.path))?;
    }
    for required in [
        "character_csv",
        "skill_csv",
        super::skill_quest_logic::KIND,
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
    result.skill_battle_values = result
        .skills
        .values()
        .map(|skill| Ok::<_, String>((skill.id, skill.battle_values()?)))
        .collect::<Result<_, _>>()?;
    validate_references(&mut result, files)?;
    for entry in &manifest.files {
        let ids = match entry.kind.as_str() {
            super::skill_quest_logic::KIND => {
                result.skill_quest_logic =
                    super::skill_quest_logic::parse(&files[&entry.path], &result.skills)
                        .map_err(|error| format!("{}: {error}", entry.path))?;
                result.skill_quest_logic_fingerprint_sha256 = Some(entry.sha256.clone());
                continue;
            }
            "character_quest_display_json" => result.characters.keys().copied().collect(),
            "skill_quest_display_json" => result.skills.keys().copied().collect(),
            _ => continue,
        };
        let records = validate_display_dictionary(entry, &files[&entry.path], &ids)?;
        if entry.kind == "skill_quest_display_json" {
            result.skill_voices = records;
        } else {
            result.character_attack_effects = records;
        }
    }
    for (&id, enemies) in &result.quest_enemies {
        for skill in enemies
            .values()
            .flat_map(|enemy| [enemy.skill1, enemy.skill2])
        {
            if result.requires_missing_skill_logic(skill) {
                result
                    .quest_blockers
                    .entry(id)
                    .or_default()
                    .insert(format!("invalid_skill_quest_logic:missing_skill:{skill}"));
            }
        }
    }
    Ok(result)
}

impl Sources {
    fn requires_missing_skill_logic(&self, id: u32) -> bool {
        self.skills
            .get(&id)
            .is_some_and(super::skill_quest_logic::required)
            && !self.skill_quest_logic.contains_key(&id)
    }

    pub(super) fn validate_party_skill_logic(
        &self,
        party: &crate::quest::party::Snapshot,
    ) -> Result<(), String> {
        for member in &party.members {
            let character = self
                .characters
                .get(&member.character_id)
                .ok_or("Unknown Quest CharacterID")?;
            for id in character.loadout.skill_ids().iter().copied() {
                if self.requires_missing_skill_logic(id) {
                    return Err(format!("invalid_skill_quest_logic:missing_skill:{id}"));
                }
            }
        }
        Ok(())
    }
}

fn parse_source(result: &mut Sources, entry: &Entry, text: &str) -> Result<(), String> {
    match entry.kind.as_str() {
        "quest_metadata_json" => {
            let id = quest_metadata_id(&entry.path)?;
            match crate::quest::metadata::Metadata::parse(id, text) {
                Ok(metadata) => {
                    result.quest_metadata.insert(id, metadata);
                }
                Err(error) => {
                    result
                        .quest_blockers
                        .entry(id)
                        .or_default()
                        .insert(format!("invalid_quest_metadata:{error}"));
                }
            }
        }
        "character_quest_display_json"
        | "skill_quest_display_json"
        | super::skill_quest_logic::KIND => {}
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
                result
                    .gacha_table_fingerprints
                    .insert(entry.path.clone(), entry.sha256.clone());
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
            result.ability_battle_values = result
                .abilities
                .iter()
                .filter_map(|(&id, source)| source.battle_values().map(|values| (id, values)))
                .collect();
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
            for (quest, rewards) in catalog.quest_rewards {
                crate::serialization::json::canonical_u32(&quest)?;
                if let std::collections::btree_map::Entry::Vacant(slot) =
                    result.rewards.entry(quest.clone())
                {
                    slot.insert(rewards);
                    result.quest_reward_sources.insert(
                        quest,
                        QuestRewardSource {
                            path: entry.path.clone(),
                            sha256: entry.sha256.clone(),
                        },
                    );
                } else {
                    return Err(format!(
                        "duplicate_catalog_id: QuestID {quest} in {}",
                        entry.path
                    ));
                }
            }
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

fn validate_display_dictionary(
    entry: &Entry,
    text: &str,
    ids: &BTreeSet<u32>,
) -> Result<BTreeMap<u32, Option<i32>>, String> {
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
    let mut effects = BTreeMap::new();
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
        let field = if skill { "voice" } else { "animationeffect" };
        let value = record[field]
            .as_i64()
            .and_then(|value| i32::try_from(value).ok());
        effects.insert(id, value);
    }
    Ok(effects)
}

fn validate_references(
    result: &mut Sources,
    files: &BTreeMap<String, String>,
) -> Result<(), String> {
    let character_ids = result.characters.keys().copied().collect();
    for (path, table) in &result.gacha_tables {
        let (kind, id) = crate::assets::gacha_source::identity(path)?;
        let mut blockers = BTreeSet::new();
        if let Err(error) = table.validate(&character_ids) {
            blockers.insert(error);
        }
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
    let item_ids = result
        .items
        .keys()
        .map(|id| crate::serialization::json::canonical_u32(id))
        .collect::<Result<BTreeSet<_>, _>>()?;
    result.rewards.retain(|key, _| {
        key.parse::<u32>()
            .is_ok_and(|id| result.quest_paths.contains_key(&id))
    });
    for (key, rewards) in &result.rewards {
        let id = crate::serialization::json::canonical_u32(key)?;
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
        if !result.rewards.contains_key(&id.to_string()) {
            blockers.insert("quest_rewards_entry_missing".into());
        }
        let Some(text) = files.get(path) else {
            result.quest_blockers.insert(*id, blockers);
            continue;
        };
        let definition = match crate::quest::definition(text, &item_ids) {
            Ok(definition) => definition,
            Err(error) => {
                blockers.insert(format!("invalid_quest_definition:QuestID {id}: {error}"));
                result.quest_blockers.insert(*id, blockers);
                continue;
            }
        };
        let metadata_path = format!("./assets/data/quest_metadata/{id}.json");
        match files.get(&metadata_path) {
            None => {
                if !blockers.contains("unavailable_quest_metadata")
                    && !blockers.contains("invalid_quest_metadata:invalid_utf8")
                {
                    blockers.insert("invalid_quest_metadata:manifest_entry_missing".into());
                }
            }
            Some(_)
                if result
                    .quest_metadata
                    .get(id)
                    .is_some_and(|metadata| !metadata.matches_definition(&definition)) =>
            {
                result.quest_metadata.remove(id);
                blockers.insert("quest_metadata_definition_mismatch".into());
            }
            Some(_) => {}
        }
        for (enemy_id, enemy) in &definition.enemy_status {
            for (slot, skill) in [("skill1", enemy.skill1), ("skill2", enemy.skill2)] {
                if skill != 0 && !result.skills.contains_key(&skill) {
                    blockers.insert(format!("unresolved_enemy_skill:QuestID {id} EnemyID {enemy_id} {slot}={skill}: not in Skill Master"));
                }
            }
        }
        result.quest_enemies.insert(*id, definition.enemy_status);
        result.quest_waves.insert(*id, definition.waves);
        result.quest_blockers.insert(*id, blockers);
    }
    result
        .quest_metadata
        .retain(|id, _| result.quest_enemies.contains_key(id));
    result.rewards.retain(|key, _| {
        key.parse::<u32>()
            .ok()
            .and_then(|id| result.quest_blockers.get(&id))
            .is_none_or(|reasons| !reasons.contains("invalid_offline_reward"))
    });
    result
        .quest_reward_sources
        .retain(|id, _| result.rewards.contains_key(id));
    Ok(())
}
