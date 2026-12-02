use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn quest_storage(state: &str, operation: &str, args: &str) -> String {
    let result = serde_json::from_str(state)
        .and_then(|state| serde_json::from_str(args).map(|args| (state, args)))
        .map_err(|_| "不正なQuest保存データです")
        .and_then(|(state, args)| crate::quest::storage::apply(state, operation, &args));
    crate::serialization::value::response(result)
}

#[wasm_bindgen]
pub fn quest_party_edit(input: &str, check_only: bool) -> String {
    let result = serde_json::from_str::<serde_json::Value>(input)
        .map_err(|_| "編成データが不正です。")
        .and_then(|a| {
            if check_only {
                crate::quest::party_storage::revision(&a[2]).map(|_| serde_json::Value::Null)
            } else {
                crate::quest::party_storage::candidate(&a[0], &a[1], &a[2])
            }
        });
    crate::serialization::value::response(result)
}
