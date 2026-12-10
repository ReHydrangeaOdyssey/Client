use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn structure_model_preimage(
    adapter: &str,
    labels: &js_sys::Array,
    bytes: &js_sys::Array,
) -> Result<Vec<u8>, JsValue> {
    if labels.length() != bytes.length() {
        return Err(JsValue::from_str(
            "Structure labels and inputs differ in count",
        ));
    }
    let inputs = labels
        .iter()
        .zip(bytes.iter())
        .map(|(label, bytes)| {
            let label = label
                .as_string()
                .ok_or_else(|| JsValue::from_str("Invalid structure input label"))?;
            let bytes = bytes
                .dyn_into::<js_sys::Uint8Array>()
                .map_err(|_| JsValue::from_str("Invalid structure input bytes"))?;
            Ok((label, bytes.to_vec()))
        })
        .collect::<Result<Vec<_>, JsValue>>()?;
    crate::presentation::model_fingerprint::preimage(adapter, &inputs).map_err(JsValue::from_str)
}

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
pub fn multiply_affine_batch(pairs: &[f64]) -> Result<Vec<f64>, JsValue> {
    use crate::presentation::animation::multiply;

    const MATRIX_LEN: usize = 6;
    let (pairs, remainder) = pairs.as_chunks::<{ MATRIX_LEN * 2 }>();
    if !remainder.is_empty() {
        return Err(JsValue::from_str("Invalid affine matrix batch"));
    }
    let mut result = Vec::with_capacity(pairs.len() * MATRIX_LEN);
    for pair in pairs {
        if pair.iter().any(|value| !value.is_finite()) {
            return Err(JsValue::from_str("Invalid animation number"));
        }
        let [a, b, c, d, tx, ty, e, f, g, h, x, y] = *pair;
        result.extend(multiply([a, b, c, d, tx, ty], [e, f, g, h, x, y]));
    }
    Ok(result)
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
