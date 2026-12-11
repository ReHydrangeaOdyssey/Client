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
    crate::serialization::value::response(atlas_plan(crate::assets::plist::binary(bytes), source))
}

#[wasm_bindgen]
pub fn plan_xml_plist_atlas(input: &str, source: &str) -> String {
    crate::serialization::value::response(atlas_plan(xml_plist(input), source))
}

#[wasm_bindgen]
pub fn read_binary_plist_atlas(bytes: &[u8], source: &str) -> js_sys::Array {
    atlas_buffers(atlas_plan(crate::assets::plist::binary(bytes), source))
}

#[wasm_bindgen]
pub fn read_xml_plist_atlas(input: &str, source: &str) -> js_sys::Array {
    atlas_buffers(atlas_plan(xml_plist(input), source))
}

fn xml_plist(input: &str) -> crate::serialization::value::Outcome {
    serde_json::from_str(input)
        .map_err(|_| "Invalid plist XML tree")
        .and_then(|value| crate::assets::plist::xml_tree(&value))
}

fn atlas_plan(
    plist: crate::serialization::value::Outcome,
    source: &str,
) -> crate::serialization::value::Outcome {
    plist.and_then(|plist| {
        let source = serde_json::from_str(source).map_err(|_| "Invalid image source arguments")?;
        crate::presentation::atlas::source_plan(&plist, &source)
    })
}

fn atlas_buffers(plan: crate::serialization::value::Outcome) -> js_sys::Array {
    let mut plan = plan.and_then(|mut atlas| {
        atlas["extent"] = crate::assets::image_source::atlas_extent(&atlas["frames"])?;
        Ok(atlas)
    });
    let embedded = plan.as_mut().ok().and_then(|atlas| {
        let field = atlas["texture"].get_mut("embedded")?;
        let bytes: Vec<u8> = field
            .as_array()?
            .iter()
            .map(|value| u8::try_from(value.as_u64()?).ok())
            .collect::<Option<_>>()?;
        *field = serde_json::Value::Null;
        Some(bytes)
    });
    let result = js_sys::Array::new();
    result.push(&JsValue::from_str(&crate::serialization::value::response(
        plan,
    )));
    if let Some(bytes) = embedded {
        result.push(js_sys::Uint8Array::from(bytes.as_slice()).as_ref());
    }
    result
}
#[wasm_bindgen]
pub fn decode_plist_base64(text: &str) -> Result<Vec<u8>, JsValue> {
    crate::assets::plist::base64(text).map_err(JsValue::from_str)
}
