use crate::serialization::valid_sha256;
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Value, json};
use std::borrow::Cow;

mod dependency;
mod dictionary;
mod dictionary_revision;
mod distribution;
mod import;
mod release_manifests;

pub use dependency::resolve;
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

fn quest_checkpoint_write_recovery(text: &str, current: &Value) -> Result<Value, &'static str> {
    // SHA-256 of the empty placeholder created by opening a new OPFS destination.
    const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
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
    } else if previous.is_null() && current.as_str() == Some(EMPTY_SHA256) {
        "discard_empty"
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
            ".versions",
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
        if !matches!(name, "allow_user_asset_override") {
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

fn dictionary_update_settings(text: &Value) -> Result<Value, &'static str> {
    let mut settings = serde_json::Map::new();
    for line in text.as_str().ok_or("Invalid dictionary settings")?.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once(':').ok_or("Invalid dictionary settings")?;
        let value = value.trim();
        let value = match key {
            "update_asset_dictionary" => match value {
                "true" => json!(true),
                "false" => json!(false),
                _ => return Err("Invalid dictionary update flag"),
            },
            _ => return Err("Invalid dictionary setting"),
        };
        if settings.insert(key.into(), value).is_some() {
            return Err("Duplicate dictionary setting");
        }
    }
    Ok(Value::Object(settings))
}

fn operator_dictionary_settings(text: &Value) -> Result<Value, &'static str> {
    let mut settings = serde_json::Map::new();
    for line in text.as_str().ok_or("Invalid operator settings")?.lines() {
        let line = line.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once(':').ok_or("Invalid operator settings")?;
        let value = match (key, value.trim()) {
            ("schema_version", "1") => json!(1),
            ("update_asset_dictionary", "true") => json!(true),
            ("update_asset_dictionary", "false") => json!(false),
            _ => return Err("Invalid operator setting"),
        };
        if settings.insert(key.into(), value).is_some() {
            return Err("Duplicate operator setting");
        }
    }
    if settings.len() != 2 {
        return Err("Missing operator setting");
    }
    Ok(Value::Object(settings))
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
        "sceneDictionaryPaths" => {
            let text = a[0].as_str().ok_or("invalid_scene")?;
            let name = a[1].as_str().ok_or("invalid_scene_name")?;
            let scene = crate::ui::scene::Scene::parse(text, name).map_err(|_| "invalid_scene")?;
            Ok(json!(scene.dictionary_asset_paths()?))
        }
        "initialProgressAssetPaths" => {
            let text = a[0].as_str().ok_or("invalid_scene")?;
            let scene = crate::ui::scene::Scene::parse(text, "scene_downloading")
                .map_err(|_| "invalid_scene")?;
            let scene = serde_json::to_value(scene).map_err(|_| "invalid_scene")?;
            crate::ui::view::View::initial_progress_asset_paths(&scene)
        }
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
        "dictionaryUpdateSettings" => dictionary_update_settings(&a[0]),
        "operatorDictionarySettings" => operator_dictionary_settings(&a[0]),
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
        "staticManifestV3" => {
            release_manifests::static_manifest(a[0].as_str().ok_or("invalid_manifest")?)
        }
        "projectBuildMetadata" => release_manifests::project_build_metadata(&a[0]),
        "dictionaryManifestV1" => {
            release_manifests::dictionary_manifest(a[0].as_str().ok_or("invalid_manifest")?)
        }
        "storedDictionaryManifest" => release_manifests::stored_dictionary_manifest(
            a[0].as_str().ok_or("invalid_manifest")?,
            &a[1],
        ),
        "dictionaryReleaseText" => {
            let text = a[0].as_str().ok_or("Invalid AssetDictionary text")?;
            let data = crate::serialization::json::parse(text)
                .map_err(|_| "Invalid AssetDictionary JSON")?;
            dictionary::distribution_dictionary(&data, a[1].as_str().ok_or("Invalid extension")?)
        }
        "sharedDistributionAssets" => shared_distribution_assets(&a[0], &a[1]),
        "manifest" | "fixedBuildPlacement" => {
            let text = a[0].as_str().ok_or("invalid_manifest")?;
            let value = crate::serialization::json::parse(text).map_err(|_| "invalid_json")?;
            if method == "fixedBuildPlacement" {
                distribution::fixed_build_placement(&value)
            } else {
                manifest(&value)
            }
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
