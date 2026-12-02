use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn animation_assets(method: &str, input: &str) -> String {
    crate::serialization::value::response(
        serde_json::from_str(input)
            .map_err(|_| "Invalid animation asset arguments")
            .and_then(|args| crate::presentation::animation_assets::dispatch(method, &args)),
    )
}

#[wasm_bindgen]
pub struct QuestPresentationCore(crate::presentation::quest::QuestPresentation);

#[wasm_bindgen]
impl QuestPresentationCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self(crate::presentation::quest::QuestPresentation::default())
    }
    pub fn camera(&self) -> String {
        self.0.camera().to_string()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "invalid presentation arguments")
            .and_then(|args| self.0.call(method, &args));
        crate::serialization::value::response(result)
    }
}
impl Default for QuestPresentationCore {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
pub fn quest_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid geometry arguments")
        .and_then(|args| crate::presentation::geometry::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn scene_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid geometry arguments")
        .and_then(|args| crate::presentation::scene_geometry::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn animation(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "invalid animation arguments")
        .and_then(|args| crate::presentation::animation::dispatch(method, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn parse_export_json(bytes: &[u8]) -> String {
    crate::serialization::value::response(crate::presentation::animation_source::parse(bytes))
}

#[wasm_bindgen]
pub fn render_geometry(method: &str, input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid render arguments")
        .and_then(|a| crate::presentation::render::dispatch(method, &a));
    crate::serialization::value::response(result)
}
