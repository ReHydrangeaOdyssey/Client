use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Default)]
pub struct SceneInputCore(crate::ui::input::Input);
#[wasm_bindgen]
impl SceneInputCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        crate::serialization::value::response(
            serde_json::from_str(input)
                .map_err(|_| "Invalid pointer arguments")
                .and_then(|args| self.0.call(method, &args)),
        )
    }
}

#[wasm_bindgen]
pub fn scene_visibility(input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "Invalid Scene visibility input")
        .and_then(|value| crate::ui::visibility::evaluate(&value));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn scene_bindings(input: &str) -> String {
    let result = serde_json::from_str(input)
        .map_err(|_| "不正なAction対応表です")
        .and_then(|a| crate::ui::bindings::resolve(&a));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct SceneRuntimeCore(crate::ui::runtime::Runtime);
#[wasm_bindgen]
impl SceneRuntimeCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "Invalid Scene runtime arguments")
            .and_then(|a| self.0.call(method, &a));
        crate::serialization::value::response(result)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct SceneViewCore(crate::ui::view::View);
#[wasm_bindgen]
impl SceneViewCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn call(&mut self, method: &str, input: &str) -> String {
        let result = serde_json::from_str(input)
            .map_err(|_| "Invalid Scene view arguments")
            .and_then(|a| self.0.call(method, &a));
        crate::serialization::value::response(result)
    }
}
