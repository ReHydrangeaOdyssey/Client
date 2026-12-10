use super::dictionary::dictionary_name_key;
use super::import::dictionary_import_plan;
use super::{DICTIONARY_EXTENSIONS, MAX_SAFE_INTEGER, dictionary, hash, safe_asset, valid_sha256};
use crate::assets::release_source;
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn dictionary_generation(text: &str) -> Result<Value, &'static str> {
    let record: Value = crate::serialization::json::parse(text)
        .map_err(|_| "Invalid dictionary generation JSON")?;
    validate_generation(&record)?;
    Ok(record)
}

pub(super) fn dictionary_publication_record(
    staged: &Value,
    revision: &Value,
    commit: &Value,
    tag: &Value,
    release: &Value,
) -> Result<Value, &'static str> {
    let files = DICTIONARY_EXTENSIONS
        .iter()
        .map(|extension| {
            let file = &staged["files"][*extension];
            (
                (*extension).to_owned(),
                json!({"sha256":file["sha256"], "size_bytes":file["sizeBytes"]}),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let mut record = json!({
        "generation_id":staged["generationId"], "active_revision":revision,
        "commit_sha":commit, "release_tag":tag,
        "validation_level":staged["validationLevel"], "files":files,
    });
    for (source, target) in [
        ("version", "dictionary_version"),
        ("schema", "dictionary_schema_version"),
        ("hash", "manifest_sha256"),
    ] {
        if let Some(value) = release.get(source) {
            record[target] = value.clone();
        }
    }
    validate_generation(&record)?;
    Ok(record)
}

fn validate_generation(record: &Value) -> Result<(), &'static str> {
    validate_generation_metadata(record)?;
    validate_generation_files(&record["files"])
}

fn next_revision(current: u64) -> Option<u64> {
    // A generation starts at revision 1 and each publication adds 1.
    current
        .checked_add(1)
        .filter(|revision| *revision <= MAX_SAFE_INTEGER)
}

pub(super) fn dictionary_publication_revision(
    generation_id: &Value,
    level: &Value,
    current: &Value,
) -> Result<Value, &'static str> {
    if !generation_id
        .as_u64()
        .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        || !matches!(level.as_str(), Some("schema_only" | "digest_verified"))
    {
        return Err("Invalid dictionary generation");
    }
    let current = if current.is_null() {
        0
    } else {
        current
            .as_u64()
            .ok_or("Dictionary active revision exhausted")?
    };
    next_revision(current)
        .map(Value::from)
        .ok_or("Dictionary active revision exhausted")
}

pub(super) fn dictionary_replacement(previous: &str, next: &str) -> Result<Value, &'static str> {
    let previous = dictionary_generation(previous)?;
    let next = dictionary_generation(next)?;
    if previous["active_revision"].as_u64().and_then(next_revision)
        != next["active_revision"].as_u64()
        || previous["generation_id"] == next["generation_id"]
    {
        return Err("素材辞書の切り替え記録が不正です。");
    }
    Ok(json!([previous, next]))
}

fn validate_generation_metadata(record: &Value) -> Result<(), &'static str> {
    for key in ["generation_id", "active_revision"] {
        if !record[key]
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
        {
            return Err("Invalid dictionary generation identity");
        }
    }
    if !record["commit_sha"]
        .as_str()
        .is_some_and(|commit| release_source::valid_identity(commit, &record["release_tag"]))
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
    if let Some(version) = record.get("dictionary_version") {
        if !version
            .as_u64()
            .is_some_and(|id| (1..=MAX_SAFE_INTEGER).contains(&id))
            || record["dictionary_schema_version"] != 1
            || record["validation_level"] != "digest_verified"
            || !hash(&record["manifest_sha256"])
        {
            return Err("Invalid published dictionary generation identity");
        }
    } else if record.get("dictionary_schema_version").is_some() {
        return Err("Incomplete published dictionary generation identity");
    }
    Ok(())
}

fn validate_generation_files(files: &Value) -> Result<(), &'static str> {
    let files = files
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
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DictionaryDigestEntry {
    path: String,
    sha256: String,
}

pub(super) fn dictionary_digests(text: &str) -> Result<Value, &'static str> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct List {
        files: Vec<DictionaryDigestEntry>,
    }
    let list: List =
        crate::serialization::json::parse(text).map_err(|_| "invalid_dictionary_digests")?;
    index_dictionary_digests(list.files)
}

pub(super) fn dictionary_digest_entries(entries: &Value) -> Result<Value, &'static str> {
    let entries =
        serde::Deserialize::deserialize(entries).map_err(|_| "invalid_dictionary_digests")?;
    index_dictionary_digests(entries)
}

fn index_dictionary_digests(entries: Vec<DictionaryDigestEntry>) -> Result<Value, &'static str> {
    let mut digests = BTreeMap::new();
    for entry in entries {
        let extension = entry
            .path
            .strip_suffix("/assets_dict.json")
            .filter(|ext| DICTIONARY_EXTENSIONS.contains(ext))
            .ok_or("invalid_dictionary_digest_path")?;
        if !valid_sha256(&entry.sha256)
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

pub(super) fn valid_relocation_target_snapshots(targets: &Value, snapshots: &Value) -> Value {
    let valid = snapshots.as_object().is_some_and(|snapshots| {
        snapshots.iter().all(|(path, snapshot)| {
            targets
                .as_array()
                .is_some_and(|targets| targets.iter().any(|target| target == path))
                && valid_relocation_target_snapshot(path, snapshot)
        })
    });
    Value::Bool(valid)
}

fn valid_relocation_target_snapshot(path: &str, snapshot: &Value) -> bool {
    use crate::serialization::value::{positive_safe_u64, safe_u64};

    if positive_safe_u64(&snapshot["size_bytes"]).is_none()
        || !relocation_hash_matches(&snapshot["sha256"])
    {
        return false;
    }
    snapshot.get("receipt").is_some_and(|receipt| {
        receipt.is_null()
            || (receipt["schema_version"] == 1
                && receipt["path"] == path
                && receipt["sha256"].is_string()
                && receipt["sha256"] == snapshot["sha256"]
                && receipt["size_bytes"] == snapshot["size_bytes"]
                && positive_safe_u64(&receipt["import_id"]).is_some()
                && positive_safe_u64(&receipt["dictionary_generation_id"]).is_some()
                && safe_u64(&receipt["approved_at"]).is_some()
                && receipt["original_filename"].is_string()
                && receipt
                    .get("candidate_group_sha256")
                    .is_some_and(|group| group.is_null() || relocation_hash_matches(group)))
    })
}

fn relocation_hash_matches(mut value: &Value) -> bool {
    // Legacy recovery used RegExp.test, which stringifies single-element arrays.
    while let Some([only]) = value.as_array().map(Vec::as_slice) {
        value = only;
    }
    hash(value)
}

pub(super) fn dictionary_matches_manifest(
    active: &Value,
    manifest: &Value,
) -> Result<Value, &'static str> {
    dictionary_files_match(&active["files"], manifest, "size_bytes").map(Value::Bool)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn startup_dictionary_digests(
    manifest: &str,
    digest_list: &str,
) -> Result<Value, &'static str> {
    let manifest = crate::assets::game_assets::manifest(manifest)
        .map_err(|_| "invalid_dictionary_manifest")?;
    let digests = dictionary_digests(digest_list)?;
    let mut entries = manifest
        .files
        .iter()
        .filter(|entry| entry.kind == "asset_dictionary");
    if entries.clone().count() != DICTIONARY_EXTENSIONS.len()
        || !entries.all(|entry| {
            entry
                .path
                .split('/')
                .nth(3)
                .is_some_and(|extension| digests[extension] == entry.sha256)
        })
    {
        return Err("dictionary_digests_mismatch");
    }
    Ok(digests)
}

pub(super) fn staged_dictionary_matches_manifest(
    staged: &Value,
    manifest: &Value,
) -> Result<Value, &'static str> {
    use crate::serialization::value::positive_safe_u64;
    if positive_safe_u64(&staged["generationId"]).is_none()
        || staged["validationLevel"] != "digest_verified"
    {
        return Ok(Value::Bool(false));
    }
    dictionary_files_match(&staged["files"], manifest, "sizeBytes").map(Value::Bool)
}

fn dictionary_files_match(
    files: &Value,
    manifest: &Value,
    size_key: &str,
) -> Result<bool, &'static str> {
    let entries = manifest
        .as_array()
        .ok_or("Invalid GameAssets manifest entries")?;
    Ok(DICTIONARY_EXTENSIONS.iter().all(|extension| {
        let path = format!("./assets/dict/{extension}/assets_dict.json");
        entries.iter().any(|entry| {
            entry["kind"] == "asset_dictionary"
                && entry["path"] == path
                && entry["sha256"] == files[*extension]["sha256"]
                && entry["size_bytes"] == files[*extension][size_key]
        })
    }))
}

struct DictionaryDestination<'a> {
    name: Cow<'a, str>,
    group: Option<usize>,
}

fn dictionary_destinations<'a>(
    data: &'a Value,
    groups: &mut BTreeMap<BTreeSet<&'a str>, usize>,
) -> BTreeMap<&'a str, DictionaryDestination<'a>> {
    // Both dictionaries have passed path and group validation before topology is compared.
    let mut destinations = BTreeMap::new();
    for (original, entry) in data.as_object().unwrap() {
        let name = dictionary_name_key(original);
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
            let existing_group = groups.get(&paths).copied();
            let group = existing_group.unwrap_or(groups.len());
            for &path in &paths {
                destinations.insert(
                    path,
                    DictionaryDestination {
                        name: name.clone(),
                        group: Some(group),
                    },
                );
            }
            if existing_group.is_none() {
                groups.insert(paths, group);
            }
        }
    }
    destinations
}

pub(super) fn dictionary_transition(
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
            .entry(destination.name.as_ref())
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
        if let Some(destinations) = destinations_by_name.get(old.name.as_ref()) {
            relocated.insert(path, old.name.as_ref());
            relocation_destinations
                .entry(old.name.as_ref())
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

pub(super) fn dictionary_relocation_evidence(a: &Value) -> Result<Value, &'static str> {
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

pub(super) fn relocation_source_matches(receipt: &Value, path: &Value, evidence: &Value) -> bool {
    receipt["schema_version"] == 1
        && receipt["path"] == *path
        && [
            ("import_id", "import_id"),
            ("original_filename", "original_filename"),
            ("candidate_group_sha256", "source_group"),
            ("size_bytes", "size_bytes"),
            ("sha256", "sha256"),
        ]
        .into_iter()
        .all(|(stored, expected)| receipt.get(stored) == evidence.get(expected))
}
