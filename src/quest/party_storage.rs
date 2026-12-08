use super::party::MAX_REVISION;
use serde_json::{Value, json};

pub fn revision(value: &Value) -> Result<u64, &'static str> {
    value
        .as_u64()
        .filter(|v| *v < MAX_REVISION)
        .ok_or("編成Revisionが不正です。")
}
pub fn candidate(current: &Value, edited: &Value, expected: &Value) -> Result<Value, &'static str> {
    let expected = revision(expected)?;
    if current.is_null() {
        if expected != 0 {
            return Err("編成の保存状態が変更されています。");
        }
    } else if current["revision"].as_u64() != Some(expected) {
        return Err("別の画面で編成が更新されています。");
    }
    let mut result = edited
        .as_object()
        .cloned()
        .ok_or("編成データが不正です。")?;
    result.insert("schema_version".into(), json!(3));
    // Each committed edit increments revision by exactly one; a new party starts at one.
    result.insert("revision".into(), json!(expected + 1));
    Ok(Value::Object(result))
}
