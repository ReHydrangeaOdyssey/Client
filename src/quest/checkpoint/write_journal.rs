use crate::serialization::valid_sha256;
use serde::Serialize;
use serde_json::{Value, json};

const SCHEMA_VERSION: u64 = 1;
const INVALID: &str = "invalid_checkpoint_write_record";

#[derive(Serialize)]
struct CheckpointWrite<'a> {
    schema_version: u64,
    previous_sha256: &'a Value,
    next_sha256: &'a Value,
}

fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(valid_sha256)
}

fn optional_hash(value: &Value) -> bool {
    value.is_null() || hash(value)
}

pub(crate) fn create(previous: &Value, next: &Value) -> Result<Value, &'static str> {
    if !optional_hash(previous) || !hash(next) {
        return Err(INVALID);
    }
    serde_json::to_string(&CheckpointWrite {
        schema_version: SCHEMA_VERSION,
        previous_sha256: previous,
        next_sha256: next,
    })
    .map(Value::String)
    .map_err(|_| INVALID)
}

pub(crate) fn recover(text: &str, current: &Value) -> Result<Value, &'static str> {
    // SHA-256 of the empty placeholder created by opening a new OPFS destination.
    const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let record: Value = crate::serialization::json::parse(text).map_err(|_| INVALID)?;
    let previous = record
        .get("previous_sha256")
        .filter(|value| optional_hash(value))
        .ok_or(INVALID)?;
    let next = &record["next_sha256"];
    if record.as_object().is_none_or(|record| record.len() != 3)
        || record["schema_version"].as_u64() != Some(SCHEMA_VERSION)
        || !hash(next)
        || !optional_hash(current)
    {
        return Err(INVALID);
    }
    let action = if current == previous || current == next {
        "finish"
    } else if previous.is_null() && current.as_str() == Some(EMPTY_SHA256) {
        "discard_empty"
    } else if current.is_null() {
        "restore"
    } else {
        "preserve"
    };
    Ok(json!({"action":action, "previous_sha256":previous}))
}
