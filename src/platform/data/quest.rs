use crate::platform::response;
use serde_json::json;
use std::collections::BTreeSet;
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn validate_quest(text: &str, enemy_ids: &str, item_ids: &str) -> String {
    response((|| {
        let enemies: BTreeSet<u32> = crate::serialization::json::parse(enemy_ids)?;
        let items: BTreeSet<u32> = crate::serialization::json::parse(item_ids)?;
        let waves = crate::quest::definition(text, &enemies, &items)?;
        Ok(json!({"wave_count": waves.len()}))
    })())
}

#[wasm_bindgen]
pub fn validate_quest_party(
    text: &str,
    characters: &str,
    abilities: &str,
    formations: &str,
) -> String {
    response((|| {
        let sources = crate::assets::game_assets::Sources {
            characters: crate::assets::character_source::parse(characters)?,
            abilities: crate::assets::ability_source::parse(abilities)?,
            formations: crate::assets::formation_source::parse(formations)?,
            ..Default::default()
        };
        let party: crate::quest::party::QuestPartyData = crate::serialization::json::parse(text)?;
        party.validate(&sources)?;
        serde_json::to_value(party).map_err(|e| e.to_string())
    })())
}
