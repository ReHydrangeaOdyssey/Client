use super::Outcome;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub fn preimage(adapter: &str, inputs: &[(String, Vec<u8>)]) -> Result<Vec<u8>, &'static str> {
    let count = u32::try_from(inputs.len()).map_err(|_| "Too many structure inputs")?;
    if adapter.is_empty() || count == 0 {
        return Err("Missing structure adapter or inputs");
    }
    let mut labels = BTreeSet::new();
    let mut bytes = b"structure-model-v1".to_vec();
    // Each variable field is encoded as its u64 big-endian byte length followed by its raw bytes.
    append(&mut bytes, adapter.as_bytes());
    bytes.extend_from_slice(&count.to_be_bytes());
    for (label, raw) in inputs {
        if label.is_empty() || !labels.insert(label.as_str()) {
            return Err("Invalid or duplicate structure input label");
        }
        append(&mut bytes, label.as_bytes());
        append(&mut bytes, raw);
    }
    Ok(bytes)
}

fn append(out: &mut Vec<u8>, field: &[u8]) {
    out.extend_from_slice(&(field.len() as u64).to_be_bytes());
    out.extend_from_slice(field);
}

pub(super) fn check_compatibility(saved: &Value, inspected: &Value) -> Outcome {
    for key in ["fingerprint", "structureSha256"] {
        if saved.get(key) != inspected.get(key) {
            return Ok(json!("display_model_fingerprint_changed"));
        }
    }
    let armatures = inspected["armatures"]
        .as_array()
        .ok_or("Invalid display model armatures")?;
    if saved
        .get("armatureName")
        .is_some_and(|name| armatures.contains(name))
    {
        Ok(Value::Null)
    } else {
        Ok(json!("display_model_armature_missing"))
    }
}
