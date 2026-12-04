use serde::Deserialize;
use serde_json::{Value, json};

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const API: &str = "https://api.github.com/repos/ReHydrangeaOdyssey/GameAssets";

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
        .filter(|asset| asset["name"] == "game_assets_manifest.json");
    let asset = matches
        .next()
        .ok_or("GameAssets expected manifest is unavailable")?;
    if matches.next().is_some() {
        return Err("Ambiguous GameAssets expected manifest");
    }
    let id = asset["id"]
        .as_u64()
        .filter(|id| (1..=MAX_SAFE).contains(id))
        .ok_or("Invalid Release asset ID")?;
    // Use the fixed repository's API, never a URL supplied in a manifest or asset description.
    Ok(json!(format!("{API}/releases/assets/{id}")))
}
