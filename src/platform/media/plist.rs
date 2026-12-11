use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn parse_binary_plist(bytes: &[u8]) -> String {
    crate::serialization::value::response(crate::assets::plist::binary(bytes))
}
#[wasm_bindgen]
pub fn parse_xml_plist_tree(input: &str) -> String {
    crate::serialization::value::response(xml_plist(input))
}

#[wasm_bindgen]
pub fn plan_binary_plist_atlas(bytes: &[u8], source: &str) -> String {
    atlas_plan(crate::assets::plist::binary(bytes), source)
}

#[wasm_bindgen]
pub fn plan_xml_plist_atlas(input: &str, source: &str) -> String {
    atlas_plan(xml_plist(input), source)
}

fn xml_plist(input: &str) -> crate::serialization::value::Outcome {
    serde_json::from_str(input)
        .map_err(|_| "Invalid plist XML tree")
        .and_then(|value| crate::assets::plist::xml_tree(&value))
}

fn atlas_plan(plist: crate::serialization::value::Outcome, source: &str) -> String {
    crate::serialization::value::response(plist.and_then(|plist| {
        let source = serde_json::from_str(source).map_err(|_| "Invalid image source arguments")?;
        crate::presentation::atlas::source_plan(&plist, &source)
    }))
}
#[wasm_bindgen]
pub fn decode_plist_base64(text: &str) -> Result<Vec<u8>, JsValue> {
    crate::assets::plist::base64(text).map_err(JsValue::from_str)
}
