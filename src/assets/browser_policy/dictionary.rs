use super::{
    asset_path_key, hash, import_extension, safe_asset, valid_asset_basename, valid_sha256,
};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn dictionary_name_key(name: &str) -> Cow<'_, str> {
    if name.bytes().any(|byte| byte.is_ascii_uppercase()) {
        Cow::Owned(name.to_ascii_lowercase())
    } else {
        Cow::Borrowed(name)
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
            || !names.insert(dictionary_name_key(name))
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
                if !valid_sha256(key) {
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

pub fn voice_reference(reference: &str, data: &Value) -> Result<Value, &'static str> {
    audio_reference(reference, data, true)
}

pub(super) fn export_json_dictionary(data: &Value) -> Result<Value, &'static str> {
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

pub(super) fn audio_reference(
    reference: &str,
    data: &Value,
    voice: bool,
) -> Result<Value, &'static str> {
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
