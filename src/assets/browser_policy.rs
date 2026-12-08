use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

mod dictionary;
mod dictionary_revision;
mod distribution;
mod import;

use dictionary::{audio_reference, export_json_dictionary};
pub use dictionary::{dictionary, voice_reference};
use dictionary_revision::{
    dictionary_digests, dictionary_generation, dictionary_matches_manifest,
    dictionary_relocation_evidence, dictionary_transition,
};
pub use distribution::manifest;
use distribution::{shared_distribution_assets, static_manifest_v2};

pub use import::DictionaryImportIndex;
pub(super) use import::import_candidate;
use import::{dictionary_import_plan, import_directory_entries, import_relative_order};

const DICTIONARY_EXTENSIONS: [&str; 6] = ["png", "jpg", "hca", "usm", "plist", "exportjson"];
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub fn local_path(path: &str) -> bool {
    !path.is_empty()
        && !path.chars().any(char::is_control)
        && !path.contains(['\\', '?', '#', ':', '%'])
        && path
            .split('/')
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

pub fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(valid_sha256)
}

pub(crate) fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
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
fn asset_path_key(path: &str) -> Cow<'_, str> {
    let filename_start = path.rfind('/').map_or(0, |index| index + 1);
    if path[filename_start..]
        .bytes()
        .any(|byte| byte.is_ascii_uppercase())
    {
        let mut normalized = path.to_owned();
        normalized[filename_start..].make_ascii_lowercase();
        Cow::Owned(normalized)
    } else {
        Cow::Borrowed(path)
    }
}

pub(super) fn import_extension(name: &str) -> Option<&'static str> {
    let (_, extension) = name.rsplit_once('.')?;
    DICTIONARY_EXTENSIONS
        .into_iter()
        .find(|allowed| extension.eq_ignore_ascii_case(allowed))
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

fn dependency_search_folders(base: &str, paths: &BTreeSet<&str>) -> BTreeSet<String> {
    let directory = &base[..base.rfind('/').map_or(0, |i| i + 1)];
    let mut folders = BTreeSet::from([directory.to_owned()]);
    let children = |root: &str, folders: &mut BTreeSet<String>| {
        for path in paths {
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
    folders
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
    let folders = dependency_search_folders(base, &paths);
    for part in [
        reference.as_str(),
        reference.rsplit('/').next().unwrap_or_default(),
    ] {
        let mut matches = folders.iter().filter_map(|folder| {
            canonical
                .get(asset_path_key(&format!("{folder}{part}")).as_ref())
                .copied()
        });
        if let Some(path) = matches.next() {
            if matches.next().is_some() {
                return Err("Ambiguous animation dependency");
            }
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
