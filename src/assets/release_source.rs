use serde::Deserialize;
use serde_json::{Value, json};

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const API: &str = "https://api.github.com/repos/ReHydrangeaOdyssey/GameAssets";
const DOWNLOAD_PREFIX: &str = "https://github.com/ReHydrangeaOdyssey/GameAssets/releases/download/";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    schema_version: u32,
    release_id: u64,
    release_tag: String,
}
pub fn source(value: &Value) -> Result<Source, &'static str> {
    let source: Source =
        serde_json::from_value(value.clone()).map_err(|_| "Invalid game_assets_source.json")?;
    if source.schema_version != 1
        || !(1..=MAX_SAFE).contains(&source.release_id)
        || source.release_tag.is_empty()
    {
        return Err("Invalid game_assets_source.json");
    }
    Ok(source)
}
pub fn metadata_url(value: &Value) -> Result<Value, &'static str> {
    let source = source(value)?;
    Ok(json!(format!("{API}/releases/{}", source.release_id)))
}
pub fn manifest_asset(value: &Value, metadata: &Value) -> Result<Value, &'static str> {
    release_asset(value, metadata, "game_assets_manifest.json")
}

pub fn dictionary_asset(value: &Value, metadata: &Value) -> Result<Value, &'static str> {
    release_asset(value, metadata, "asset_dictionary_sha256.json")
}

fn release_asset(value: &Value, metadata: &Value, name: &str) -> Result<Value, &'static str> {
    let source = source(value)?;
    if metadata["id"].as_u64() != Some(source.release_id)
        || metadata["tag_name"] != source.release_tag
    {
        return Err("GameAssets Release ID/tag mismatch");
    }
    let mut matches = metadata["assets"]
        .as_array()
        .ok_or("Missing Release assets")?
        .iter()
        .filter(|asset| asset["name"] == name);
    let asset = matches
        .next()
        .ok_or("GameAssets expectation asset is unavailable")?;
    if matches.next().is_some() {
        return Err("Ambiguous GameAssets expectation asset");
    }
    let url = asset["browser_download_url"]
        .as_str()
        .filter(|url| {
            url.strip_prefix(DOWNLOAD_PREFIX)
                .is_some_and(|suffix| !suffix.is_empty())
                && !url
                    .chars()
                    .any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\')
        })
        .ok_or("Invalid GameAssets Release download URL")?;
    Ok(json!(url))
}
