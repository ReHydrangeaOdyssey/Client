use crate::platform::response;
use serde_json::json;
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn validate_skill_sources(text: &str) -> String {
    response((|| {
        let records: Vec<crate::assets::master_source::SkillSource> =
            crate::serialization::json::parse(text)?;
        crate::assets::master_source::validate_skills(&records)?;
        Ok(json!({"record_count": records.len()}))
    })())
}

#[wasm_bindgen]
pub fn validate_game_assets_manifest(text: &str) -> String {
    response(
        crate::assets::game_assets::manifest(text)
            .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string())),
    )
}

#[wasm_bindgen]
pub fn validate_game_assets_sources(manifest: &str, files: &str) -> String {
    response((|| {
        let manifest = crate::assets::game_assets::manifest(manifest)?;
        // This envelope is generated from individually validated files, not one Scene JSON.
        let files = serde_json::from_str(files).map_err(|error| error.to_string())?;
        serde_json::to_value(crate::assets::game_assets::sources(&manifest, &files)?)
            .map_err(|error| error.to_string())
    })())
}

#[wasm_bindgen]
pub fn quest_checkpoint_wave(quest_json: &str, wave_index: u32) -> Result<Vec<u8>, JsValue> {
    crate::quest::checkpoint::raw_wave_bytes(quest_json, wave_index)
        .map(<[u8]>::to_vec)
        .map_err(|error| JsValue::from_str(&error))
}

#[wasm_bindgen]
pub fn verify_quest_resume(checkpoint: &str, quest_json: &str, metadata: &str) -> String {
    match crate::quest::checkpoint::verify_resume(checkpoint, quest_json, metadata) {
        Ok(status) => status.to_string(),
        Err(error) => response(Err(error)),
    }
}
