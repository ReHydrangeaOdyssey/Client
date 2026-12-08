use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const DICTIONARY_EXTENSIONS: [&str; 6] = ["png", "jpg", "hca", "usm", "plist", "exportjson"];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn dictionary_generation(text: &str) -> Result<Value, &'static str> {
    let record: Value = crate::serialization::json::parse(text)
        .map_err(|_| "Invalid dictionary generation JSON")?;
    for key in ["generation_id", "active_revision"] {
        if !record[key]
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        {
            return Err("Invalid dictionary generation identity");
        }
    }
    if super::release_source::source(&json!({
        "schema_version": 2, "commit_sha": record["commit_sha"], "release_tag": record["release_tag"]
    })).is_err()
        || !matches!(
            record["validation_level"].as_str(),
            Some("schema_only" | "digest_verified")
        )
        || record
            .get("manifest_sha256")
            .is_some_and(|value| !hash(value))
    {
        return Err("Invalid dictionary generation metadata");
    }
    let files = record["files"]
        .as_object()
        .filter(|files| files.len() == DICTIONARY_EXTENSIONS.len())
        .ok_or("Incomplete dictionary generation")?;
    for extension in DICTIONARY_EXTENSIONS {
        let file = files
            .get(extension)
            .ok_or("Incomplete dictionary generation")?;
        if !file["size_bytes"].as_u64().is_some_and(|size| {
            (1..=crate::serialization::json::MAX_JSON_BYTES as u64).contains(&size)
        }) || !hash(&file["sha256"])
        {
            return Err("Invalid dictionary file metadata");
        }
    }
    Ok(record)
}

fn dictionary_digests(text: &str) -> Result<Value, &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct List {
        files: Vec<Entry>,
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Entry {
        path: String,
        sha256: String,
    }
    let list: List =
        crate::serialization::json::parse(text).map_err(|_| "invalid_dictionary_digests")?;
    let mut digests = BTreeMap::new();
    for entry in list.files {
        let extension = entry
            .path
            .strip_suffix("/assets_dict.json")
            .filter(|ext| DICTIONARY_EXTENSIONS.contains(ext))
            .ok_or("invalid_dictionary_digest_path")?;
        if !hash(&json!(entry.sha256))
            || digests.insert(extension.to_owned(), entry.sha256).is_some()
        {
            return Err("invalid_or_duplicate_dictionary_digest");
        }
    }
    if digests.len() != DICTIONARY_EXTENSIONS.len() {
        return Err("incomplete_dictionary_digests");
    }
    Ok(json!(digests))
}

fn dictionary_matches_manifest(active: &Value, manifest: &Value) -> Result<Value, &'static str> {
    let entries = manifest
        .as_array()
        .ok_or("Invalid GameAssets manifest entries")?;
    let matches = DICTIONARY_EXTENSIONS.iter().all(|extension| {
        let path = format!("./assets/dict/{extension}/assets_dict.json");
        entries.iter().any(|entry| {
            entry["kind"] == "asset_dictionary"
                && entry["path"] == path
                && entry["sha256"] == active["files"][*extension]["sha256"]
                && entry["size_bytes"] == active["files"][*extension]["size_bytes"]
        })
    });
    Ok(json!(matches))
}

pub fn local_path(path: &str) -> bool {
    !path.is_empty()
        && !path.chars().any(char::is_control)
        && !path.contains(['\\', '?', '#', ':', '%'])
        && path
            .split('/')
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

pub fn voice_reference(reference: &str, data: &Value) -> Result<Value, &'static str> {
    audio_reference(reference, data, true)
}

fn export_json_dictionary(data: &Value) -> Result<Value, &'static str> {
    let paths = dictionary(data, "exportjson")?;
    let mut effects = BTreeMap::new();
    for (name, entry) in data.as_object().ok_or("Invalid AssetDictionary")? {
        let name_key = name.to_ascii_lowercase();
        let Some(effect) = name_key
            .strip_suffix(".exportjson")
            .filter(|name| name.starts_with("effect_"))
        else {
            continue;
        };
        let destinations = dictionary(&json!({(name):entry}), "exportjson")?;
        effects.insert(effect.to_owned(), destinations);
    }
    Ok(json!({"paths":paths,"effects":effects}))
}

fn audio_reference(reference: &str, data: &Value, voice: bool) -> Result<Value, &'static str> {
    let paths = dictionary(data, "hca")?;
    let mut candidates = BTreeSet::new();
    if !voice && let Some(path) = reference.strip_prefix("./assets/") {
        let key = asset_path_key(path);
        if let Some(canonical) = paths
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find(|candidate| asset_path_key(candidate) == key)
        {
            candidates.insert(canonical.to_owned());
        }
    }
    for (name, entry) in data.as_object().ok_or("Invalid audio dictionary")? {
        let key = name.to_ascii_lowercase();
        let logical = key.strip_suffix("_hca.hca").unwrap_or(&key);
        let matched_name = reference.eq_ignore_ascii_case(name)
            || reference.eq_ignore_ascii_case(logical)
            || (voice
                && reference
                    .strip_prefix("voice/")
                    .is_some_and(|name| name.eq_ignore_ascii_case(&key)));
        if !matched_name {
            continue;
        }
        let paths = dictionary(&json!({(name):entry}), "hca")?;
        for path in paths.as_array().ok_or("Invalid Voice dictionary paths")? {
            candidates.insert(path.as_str().ok_or("Invalid audio path")?.to_owned());
        }
    }
    if candidates.is_empty() && voice {
        return Err("Voice reference is missing");
    }
    Ok(json!(
        candidates
            .into_iter()
            .map(|path| format!("./assets/{path}"))
            .collect::<Vec<_>>()
    ))
}
pub fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn quest_checkpoint_write_recovery(text: &str, current: &Value) -> Result<Value, &'static str> {
    let record: Value =
        crate::serialization::json::parse(text).map_err(|_| "invalid_checkpoint_write_record")?;
    let previous = record
        .get("previous_sha256")
        .filter(|value| value.is_null() || hash(value))
        .ok_or("invalid_checkpoint_write_record")?;
    let next = &record["next_sha256"];
    if record.as_object().is_none_or(|record| record.len() != 3)
        || record["schema_version"].as_u64() != Some(1)
        || !hash(next)
        || (!current.is_null() && !hash(current))
    {
        return Err("invalid_checkpoint_write_record");
    }
    let action = if current == previous || current == next {
        "finish"
    } else if current.is_null() {
        "restore"
    } else {
        "preserve"
    };
    Ok(json!({"action":action, "previous_sha256":previous}))
}
pub fn safe_asset(path: &str) -> bool {
    let root = path.split('/').next().unwrap_or_default();
    local_path(path)
        && ![
            "assets",
            "scene",
            "dict",
            "asset_dictionary",
            "data",
            "formation",
            "gacha",
            "quest",
            "master_data",
            "fallback_assets",
            ".scene_generated",
        ]
        .iter()
        .any(|reserved| root.eq_ignore_ascii_case(reserved))
}

fn valid_asset_basename(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, _)| {
        !stem.is_empty()
            && stem.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'(' | b')' | b' ')
            })
    })
}
fn asset_path_key(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((directory, filename)) => format!("{directory}/{}", filename.to_ascii_lowercase()),
        None => path.to_ascii_lowercase(),
    }
}

pub fn dictionary(data: &Value, extension: &str) -> Result<Value, &'static str> {
    let data = data.as_object().ok_or("Invalid AssetDictionary")?;
    let extension = extension.to_ascii_lowercase();
    let mut names = BTreeSet::new();
    let mut paths = BTreeMap::new();
    for (name, entry) in data {
        if import_extension(name) != Some(extension.as_str())
            || !valid_asset_basename(name)
            || !names.insert(name.to_ascii_lowercase())
        {
            return Err("Invalid AssetDictionary entry");
        }
        let path = entry["path"]
            .as_str()
            .ok_or("Invalid AssetDictionary entry")?;
        let groups = entry["paths"]
            .as_object()
            .ok_or("Invalid AssetDictionary entry")?;
        if entry.get("sha256").is_some_and(|v| !hash(v)) {
            return Err("Invalid AssetDictionary entry");
        }
        let allowed = if !path.is_empty() {
            if !groups.is_empty() {
                return Err("Ambiguous AssetDictionary path");
            }
            vec![path]
        } else {
            if groups.is_empty() {
                return Err("Empty AssetDictionary paths");
            }
            let mut allowed = Vec::new();
            for (key, values) in groups {
                if !hash(&json!(key)) {
                    return Err("Invalid AssetDictionary group");
                }
                for value in values
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or("Invalid AssetDictionary group")?
                {
                    allowed.push(
                        value
                            .as_str()
                            .ok_or("Invalid or duplicate AssetDictionary path")?,
                    );
                }
            }
            allowed
        };
        for path in allowed {
            if !safe_asset(path)
                || import_extension(path) != Some(extension.as_str())
                || paths.insert(asset_path_key(path), path).is_some()
            {
                return Err("Invalid or duplicate AssetDictionary path");
            }
        }
    }
    let paths: BTreeSet<_> = paths.into_values().collect();
    Ok(json!(paths))
}

struct DictionaryDestination {
    name: String,
    group: Option<usize>,
}

fn dictionary_destinations<'a>(
    data: &'a Value,
    groups: &mut BTreeMap<BTreeSet<&'a str>, usize>,
) -> BTreeMap<&'a str, DictionaryDestination> {
    // Both dictionaries have passed path and group validation before topology is compared.
    let mut destinations = BTreeMap::new();
    for (original, entry) in data.as_object().unwrap() {
        let name = original.to_ascii_lowercase();
        let path = entry["path"].as_str().unwrap();
        if !path.is_empty() {
            destinations.insert(path, DictionaryDestination { name, group: None });
            continue;
        }
        for group in entry["paths"].as_object().unwrap().values() {
            let paths = group
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap())
                .collect::<BTreeSet<_>>();
            let group_index = groups.len();
            let group = *groups.entry(paths.clone()).or_insert(group_index);
            for path in paths {
                destinations.insert(
                    path,
                    DictionaryDestination {
                        name: name.clone(),
                        group: Some(group),
                    },
                );
            }
        }
    }
    destinations
}

fn dictionary_transition(
    previous: &Value,
    next: &Value,
    extension: &str,
) -> Result<Value, &'static str> {
    dictionary(previous, extension)?;
    dictionary(next, extension)?;
    let mut groups = BTreeMap::new();
    let previous = dictionary_destinations(previous, &mut groups);
    let next = dictionary_destinations(next, &mut groups);
    let mut destinations_by_name = BTreeMap::<&str, Vec<&str>>::new();
    for (&path, destination) in &next {
        destinations_by_name
            .entry(&destination.name)
            .or_default()
            .push(path);
    }
    let mut retained = Vec::new();
    let mut recheck = Vec::new();
    let mut removed = Vec::new();
    let mut relocated = BTreeMap::new();
    let mut relocation_destinations = BTreeMap::new();
    for (path, old) in &previous {
        match next.get(path) {
            Some(new) if old.name == new.name && old.group == new.group => {
                retained.push(path);
                continue;
            }
            Some(new) => {
                recheck.push(path);
                if old.name != new.name {
                    continue;
                }
            }
            None => removed.push(path),
        }
        if let Some(destinations) = destinations_by_name.get(old.name.as_str()) {
            relocated.insert(path, &old.name);
            relocation_destinations
                .entry(&old.name)
                .or_insert(destinations);
        }
    }
    let added: Vec<_> = next
        .keys()
        .filter(|path| !previous.contains_key(*path))
        .collect();
    Ok(json!({
        "retained":retained,"recheck":recheck,"removed":removed,"added":added,
        "relocated":relocated,"relocation_destinations":relocation_destinations
    }))
}

pub(super) fn import_extension(name: &str) -> Option<&'static str> {
    let (_, extension) = name.rsplit_once('.')?;
    ["png", "jpg", "hca", "usm", "plist", "exportjson"]
        .into_iter()
        .find(|allowed| extension.eq_ignore_ascii_case(allowed))
}

fn dictionary_relocation_evidence(a: &Value) -> Result<Value, &'static str> {
    let receipt = &a[2];
    let path = a[3]
        .as_str()
        .and_then(|path| path.strip_prefix("./assets/"))
        .filter(|path| safe_asset(path))
        .ok_or("Invalid dictionary relocation source")?;
    let id = |key: &str| {
        receipt[key]
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
    };
    if receipt["schema_version"] != 1
        || receipt["path"] != a[3]
        || receipt["size_bytes"] != a[4]
        || receipt["sha256"] != a[5]
        || !hash(&receipt["sha256"])
        || !id("import_id")
        || !id("dictionary_generation_id")
        || receipt["approved_at"]
            .as_u64()
            .is_none_or(|ms| ms > MAX_SAFE_INTEGER)
    {
        return Ok(Value::Null);
    }
    let group = &receipt["candidate_group_sha256"];
    if receipt.get("candidate_group_sha256").is_none() || (!group.is_null() && !hash(group)) {
        return Ok(Value::Null);
    }
    let name = &receipt["original_filename"];
    let old = dictionary_import_plan(&json!([a[0], name, a[4], a[5], group]));
    let Ok(old) = old else { return Ok(Value::Null) };
    if old["status"] != "matched"
        || &old["group"] != group
        || !old["paths"]
            .as_array()
            .is_some_and(|paths| paths.iter().any(|saved| saved == path))
    {
        return Ok(Value::Null);
    }
    let plan = dictionary_import_plan(&json!([a[1], name, a[4], a[5], a[6]]))?;
    Ok(json!({
        "original_filename":name,"sha256":a[5],"size_bytes":a[4],"plan":plan,
        "source_paths":old["paths"],"source_group":group,"import_id":receipt["import_id"]
    }))
}

fn import_directory_entries(entries: &Value, eligible_only: bool) -> Result<Value, &'static str> {
    let entries = entries
        .as_array()
        .ok_or("Invalid import directory entries")?;
    let mut ordered = BTreeMap::new();
    for (index, entry) in entries.iter().enumerate() {
        let name = entry[0]
            .as_str()
            .filter(|name| !name.is_empty() && !matches!(*name, "." | "..") && !name.contains('/'))
            .ok_or("Invalid import directory entry name")?;
        match entry[1].as_str() {
            Some("file") if eligible_only && import_extension(name).is_none() => continue,
            Some("directory" | "file") => {}
            _ => return Err("Invalid import directory entry kind"),
        }
        if ordered.insert(name, index).is_some() {
            return Err("Duplicate import directory entry");
        }
    }
    Ok(json!(ordered.into_values().collect::<Vec<_>>()))
}

pub(super) fn import_candidate(name: &Value, size: &Value) -> Result<Value, &'static str> {
    let name = name.as_str().ok_or("Invalid import filename")?;
    let size = size
        .as_u64()
        .filter(|size| *size <= MAX_SAFE_INTEGER)
        .ok_or("Invalid import file size")?;
    let reason = if size == 0 {
        Some("empty_file")
    } else if import_extension(name).is_none() {
        Some("unsupported_extension")
    } else if !valid_asset_basename(name) {
        Some("invalid_name")
    } else {
        None
    };
    Ok(json!(reason))
}

fn import_relative_order(paths: &Value) -> Result<Value, &'static str> {
    let paths = paths.as_array().ok_or("Invalid folder selection")?;
    let paths = paths
        .iter()
        .map(|value| {
            let path = value.as_str().ok_or("Invalid folder path")?;
            if path.split('/').any(|part| matches!(part, "" | "." | ".."))
                || path.chars().any(|c| c.is_control() || c == '\\')
            {
                return Err("Invalid folder path");
            }
            Ok(path)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut order: Vec<_> = (0..paths.len()).collect();
    order.sort_unstable_by(|&a, &b| paths[a].split('/').cmp(paths[b].split('/')));
    Ok(json!(order))
}

fn local_asset_preferences(text: &Value) -> Result<Value, &'static str> {
    let text = text.as_str().ok_or("Invalid local asset configuration")?;
    let mut preferences = serde_json::Map::new();
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or_default().trim_end();
        if line.trim().is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err("Invalid local asset configuration");
        };
        if !matches!(
            name,
            "verify_asset_dictionary_sha256" | "allow_user_asset_override"
        ) {
            return Err("Invalid local asset configuration");
        }
        let value = match value.trim() {
            "true" => true,
            "false" => false,
            _ => return Err("Invalid local asset configuration"),
        };
        if preferences.insert(name.to_owned(), json!(value)).is_some() {
            return Err("Duplicate local asset configuration key");
        }
    }
    Ok(Value::Object(preferences))
}

fn dictionary_import_plan(arguments: &Value) -> Result<Value, &'static str> {
    let reason = import_candidate(&arguments[1], &arguments[2])?;
    if !reason.is_null() {
        return Ok(json!({"status": "invalid", "reason": reason}));
    }
    let text = arguments[0]
        .as_str()
        .ok_or("Invalid AssetDictionary text")?;
    let extension = arguments[1]
        .as_str()
        .and_then(import_extension)
        .ok_or("Invalid asset extension")?;
    DictionaryImportIndex::new(text, extension)?.plan(
        &arguments[1],
        &arguments[2],
        &arguments[3],
        &arguments[4],
    )
}

pub struct DictionaryImportIndex {
    extension: String,
    entries: BTreeMap<String, Value>,
}

impl DictionaryImportIndex {
    pub fn new(text: &str, extension: &str) -> Result<Self, &'static str> {
        let data: Value =
            crate::serialization::json::parse(text).map_err(|_| "Invalid AssetDictionary JSON")?;
        dictionary(&data, extension)?;
        let Value::Object(data) = data else {
            return Err("Invalid AssetDictionary");
        };
        let entries = data
            .into_iter()
            .map(|(key, entry)| (key.to_ascii_lowercase(), entry))
            .collect();
        Ok(Self {
            extension: extension.to_ascii_lowercase(),
            entries,
        })
    }

    pub fn preflight(&self, name: &Value, size: &Value) -> Result<Value, &'static str> {
        let reason = import_candidate(name, size)?;
        if !reason.is_null() {
            return Ok(json!({"status": "invalid", "reason": reason}));
        }
        let name = name.as_str().ok_or("Invalid asset import name")?;
        if import_extension(name) != Some(self.extension.as_str()) {
            return Err("Invalid asset extension for dictionary");
        }
        let Some(entry) = self.entries.get(&name.to_ascii_lowercase()) else {
            return Ok(json!({"status": "unmatched"}));
        };
        if let Some(path) = entry["path"].as_str().filter(|path| !path.is_empty()) {
            return Ok(json!({"status": "matched", "paths": [path]}));
        }
        Ok(json!({"status": "hash_required"}))
    }

    pub fn plan(
        &self,
        name: &Value,
        size: &Value,
        digest: &Value,
        group: &Value,
    ) -> Result<Value, &'static str> {
        let preflight = self.preflight(name, size)?;
        if preflight["status"] == "invalid" {
            return Ok(preflight);
        }
        let content_hash = digest
            .as_str()
            .filter(|_| hash(digest))
            .ok_or("Invalid imported asset hash")?;
        if preflight["status"] != "hash_required" {
            return Ok(preflight);
        }
        let name = name.as_str().ok_or("Invalid asset import name")?;
        let entry = self
            .entries
            .get(&name.to_ascii_lowercase())
            .ok_or("Missing AssetDictionary entry")?;
        let groups = &entry["paths"];
        let selection = if groups.get(content_hash).is_some() {
            content_hash
        } else if group.is_null() {
            return Ok(json!({"status": "selection_required", "groups": groups}));
        } else {
            group
                .as_str()
                .filter(|key| groups.get(key).is_some())
                .ok_or("Invalid AssetDictionary candidate selection")?
        };
        Ok(json!({"status": "matched", "paths": groups[selection], "group": selection}))
    }
}

pub fn manifest(value: &Value) -> Result<Value, &'static str> {
    if !hash(&value["version"]) {
        return Err("invalid_manifest");
    }
    let files = value["files"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("invalid_manifest")?;
    let mut paths = BTreeSet::new();
    let mut plan = Vec::new();
    for entry in files {
        let path = entry["path"].as_str().ok_or("invalid_reference_or_size")?;
        if !local_path(path)
            || !hash(&entry["sha256"])
            || !paths.insert(path)
            || entry["size_bytes"]
                .as_u64()
                .is_none_or(|n| n > 9_007_199_254_740_991)
        {
            return Err("invalid_reference_or_size");
        }
        if path.starts_with("assets/")
            && !path.starts_with("assets/scene/")
            && !path.starts_with("assets/fallback_assets/")
        {
            return Ok(json!({"invalid_path":path}));
        }
        let mut parts: Vec<&str> = path.split('/').collect();
        if !path.starts_with("assets/") {
            parts.insert(0, "game");
        }
        let content_type = match path.rsplit('.').next() {
            Some("wasm") => "application/wasm",
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            Some("html") => "text/html; charset=utf-8",
            Some("svg") => "image/svg+xml",
            _ => "application/json",
        };
        plan.push(json!({"parts":parts,"content_type":content_type}));
    }
    Ok(json!({"files":plan}))
}

fn static_manifest_v2(text: &str, active_game_data: &Value) -> Result<Value, &'static str> {
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Manifest {
        schema_version: u32,
        client_build_id: u64,
        files: Vec<Entry>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Entry {
        path: String,
        size_bytes: u64,
        sha256: String,
        required_for: String,
    }

    let manifest: Manifest = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
    if manifest.schema_version != 2
        || !(1..=(1 << 48) - 1).contains(&manifest.client_build_id)
        || manifest.files.is_empty()
    {
        return Err("invalid_static_manifest_identity");
    }
    let mut previous = "";
    let mut game_data = Vec::new();
    for entry in &manifest.files {
        let path = entry
            .path
            .strip_prefix("./")
            .ok_or("invalid_static_manifest_path")?;
        if path.split_once('/').is_some_and(|(root, relative)| {
            root.eq_ignore_ascii_case("assets")
                && super::character_source::local_collection_path(relative)
        }) {
            return Err("local_character_collection_in_distribution");
        }
        if !local_path(path)
            || path <= previous
            || entry.size_bytes > 9_007_199_254_740_991
            || !hash(&json!(entry.sha256))
            || !matches!(entry.required_for.as_str(), "client" | "scene" | "optional")
        {
            return Err("invalid_static_manifest_entry");
        }
        if matches!(
            path,
            "game_assets_source.json"
                | "game_assets_manifest.json"
                | "asset_dictionary_sha256.json"
        ) {
            game_data
                .push(json!({"path":path,"size_bytes":entry.size_bytes,"sha256":entry.sha256}));
        }
        previous = path;
    }
    let game_data = Value::Array(game_data);
    Ok(json!({"client_build_id":manifest.client_build_id,
        "game_data_changed":!active_game_data.is_null() && active_game_data != &game_data,
        "game_data":game_data}))
}

fn shared_distribution_assets(client: &Value, game: &Value) -> Result<Value, &'static str> {
    const MISMATCH: &str = "static_game_assets_manifest_mismatch";
    let client = client.as_array().ok_or(MISMATCH)?;
    let game = game.as_array().ok_or(MISMATCH)?;
    let paths: BTreeMap<_, _> = game
        .iter()
        .filter_map(|entry| Some((entry["path"].as_str()?, entry)))
        .collect();
    let mut scenes: BTreeSet<_> = game
        .iter()
        .filter(|entry| entry["kind"] == "scene_json")
        .filter_map(|entry| entry["path"].as_str())
        .collect();
    for entry in client {
        let path = entry["path"].as_str().ok_or(MISMATCH)?;
        let expected = paths.get(path).ok_or(MISMATCH)?;
        if entry["size_bytes"] != expected["size_bytes"] || entry["sha256"] != expected["sha256"] {
            return Err(MISMATCH);
        }
        if path == "./assets/fallback_assets/character.png" {
            if expected["kind"] != "fallback_asset" {
                return Err(MISMATCH);
            }
        } else if !scenes.remove(path) {
            return Err(MISMATCH);
        }
    }
    if !scenes.is_empty() {
        return Err(MISMATCH);
    }
    Ok(Value::Null)
}
pub fn resolve(reference: &str, base: &str, paths: &[Value]) -> Result<Value, &'static str> {
    let reference = reference.replace('\\', "/");
    if !local_path(&reference) || reference.chars().any(char::is_control) {
        return Err("Unsafe dependency reference");
    }
    let paths: BTreeSet<&str> = paths
        .iter()
        .map(|p| p.as_str().ok_or("Invalid dependency path"))
        .collect::<Result<_, _>>()?;
    let mut canonical = BTreeMap::new();
    for path in &paths {
        if canonical.insert(asset_path_key(path), *path).is_some() {
            return Err("Ambiguous animation dependency");
        }
    }
    let directory = &base[..base.rfind('/').map_or(0, |i| i + 1)];
    let mut folders = BTreeSet::from([directory.to_owned()]);
    let children = |root: &str, folders: &mut BTreeSet<String>| {
        for path in &paths {
            if let Some(rest) = path.strip_prefix(root)
                && let Some(slash) = rest.find('/')
            {
                folders.insert(format!("{root}{}", &rest[..slash + 1]));
            }
        }
    };
    children(directory, &mut folders);
    let parts: Vec<&str> = directory.trim_end_matches('/').split('/').collect();
    if parts.len() > 2
        && [
            "export",
            "exportjson",
            "json",
            "armature",
            "armatures",
            "animation",
            "animations",
            "res",
            "resources",
            "texture",
            "textures",
            "atlas",
            "atlases",
            "image",
            "images",
            "sprites",
            "assets",
        ]
        .contains(&parts.last().unwrap_or(&"").to_ascii_lowercase().as_str())
    {
        let parent = format!("{}/", parts[..parts.len() - 1].join("/"));
        folders.insert(parent.clone());
        children(&parent, &mut folders);
    }
    for part in [
        reference.as_str(),
        reference.rsplit('/').next().unwrap_or_default(),
    ] {
        let matches: Vec<&str> = folders
            .iter()
            .filter_map(|folder| {
                canonical
                    .get(&asset_path_key(&format!("{folder}{part}")))
                    .copied()
            })
            .collect();
        if matches.len() > 1 {
            return Err("Ambiguous animation dependency");
        }
        if let Some(path) = matches.first() {
            return Ok(json!(path));
        }
    }
    Ok(Value::Null)
}
pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "questCheckpointWriteRecovery" => quest_checkpoint_write_recovery(
            a[0].as_str().ok_or("invalid_checkpoint_write_record")?,
            &a[1],
        ),
        "voiceReference" => voice_reference(a[0].as_str().ok_or("Invalid Voice reference")?, &a[1]),
        "dictionary" => dictionary(&a[0], a[1].as_str().ok_or("Invalid asset extension")?),
        "exportJsonDictionaryText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            export_json_dictionary(&data)
        }
        "assetPathKey" => {
            let path = a[0]
                .as_str()
                .filter(|path| safe_asset(path))
                .ok_or("Invalid asset path")?;
            Ok(json!(asset_path_key(path)))
        }
        "dictionaryText" | "voiceReferenceText" | "effectReferenceText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            let argument = a[1]
                .as_str()
                .ok_or("Invalid AssetDictionary lookup argument")?;
            match method {
                "dictionaryText" => dictionary(&data, argument),
                "effectReferenceText" => audio_reference(argument, &data, false),
                _ => voice_reference(argument, &data),
            }
        }
        "dictionaryDigests" => {
            dictionary_digests(a[0].as_str().ok_or("invalid_dictionary_digests")?)
        }
        "dictionaryMatchesManifest" => dictionary_matches_manifest(&a[0], &a[1]),
        "dictionaryTransition" => {
            let previous =
                crate::serialization::json::parse(a[0].as_str().ok_or("Invalid AssetDictionary")?)
                    .map_err(|_| "Invalid AssetDictionary")?;
            let next =
                crate::serialization::json::parse(a[1].as_str().ok_or("Invalid AssetDictionary")?)
                    .map_err(|_| "Invalid AssetDictionary")?;
            dictionary_transition(
                &previous,
                &next,
                a[2].as_str().ok_or("Invalid asset extension")?,
            )
        }
        "dictionaryGeneration" => {
            dictionary_generation(a[0].as_str().ok_or("Invalid dictionary generation text")?)
        }
        "dictionaryImportPlan" => dictionary_import_plan(a),
        "dictionaryRelocationEvidence" => dictionary_relocation_evidence(a),
        "assetImportDirectoryEntries" => import_directory_entries(&a[0], true),
        "assetImportWalkEntries" => import_directory_entries(&a[0], false),
        "assetImportCandidate" => import_candidate(&a[0], &a[1]),
        "assetImportRelativeOrder" => import_relative_order(&a[0]),
        "localAssetPreferences" => local_asset_preferences(&a[0]),
        "addAssetAssignment" => super::import_assignments::add(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
            a[1].as_u64().ok_or("Invalid asset import ID")?,
            &a[2],
        ),
        "assetAssignments" => super::import_assignments::validate(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
        ),
        "removeAssetAssignment" => super::import_assignments::remove(
            a[0].as_str().ok_or("Invalid asset assignments JSON")?,
            a[1].as_u64().ok_or("Invalid asset import ID")?,
        ),
        "assetOperationJournal" => super::import_journal::validate(
            a[0].as_str().ok_or("Invalid asset operation JSON")?,
            a[1].as_u64().ok_or("Invalid asset operation ID")?,
        ),
        "assetOperationDestinations" => super::import_journal::destinations(&a[0]),
        "assetImportBatch" => super::import_batch::validate(&a[0]),
        "assetRepairOperation" => super::import_repair::validate(&a[0], &a[1]),
        "assetWriterState" => super::writer_state::validate(&a[0]),
        "assetWriterPaths" => super::writer_state::destination_paths(&a[0]),
        "drainAssetWriterTicket" => super::writer_state::drain(&a[0], &a[1]),
        "jsonByteLimit" => Ok(json!(crate::serialization::json::MAX_JSON_BYTES)),
        "staticManifestV2" => static_manifest_v2(a[0].as_str().ok_or("invalid_manifest")?, &a[1]),
        "sharedDistributionAssets" => shared_distribution_assets(&a[0], &a[1]),
        "manifest" => {
            let text = a[0].as_str().ok_or("invalid_manifest")?;
            let value = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
            manifest(&value)
        }
        "resolve" => resolve(
            a[0].as_str().ok_or("Invalid dependency reference")?,
            a[1].as_str().ok_or("Invalid dependency base")?,
            a[2].as_array().ok_or("Invalid dependency paths")?,
        ),
        "source" => super::release_source::source(&a[0]),
        "sourceText" => {
            let text = a[0].as_str().ok_or("invalid_source")?;
            let source = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
            super::release_source::source(&source)
        }
        "revision" => {
            if hash(&a[0]) {
                Ok(Value::Null)
            } else {
                Err("invalid_revision")
            }
        }
        _ => Err("Unknown asset policy"),
    }
}
