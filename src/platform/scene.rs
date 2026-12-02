use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn scene_visibility(input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid Scene visibility input")
        .and_then(|value| crate::ui::visibility::evaluate(&value));
    crate::presentation::response(result)
}
