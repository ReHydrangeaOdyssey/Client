use crate::platform::response;
use serde_json::json;
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub fn validate_scene(text: &str, name: &str) -> String {
    response(
        crate::ui::scene::Scene::parse(text, name)
            .and_then(|scene| serde_json::to_value(scene).map_err(|e| e.to_string())),
    )
}

#[wasm_bindgen]
pub fn resolve_transition(text: &str, condition_values: &str) -> String {
    response((|| {
        let transition: crate::ui::scene::Transition = crate::serialization::json::parse(text)?;
        let conditions: BTreeMap<String, bool> =
            crate::serialization::json::parse(condition_values)?;
        Ok(json!(transition.resolve(&conditions)?))
    })())
}
