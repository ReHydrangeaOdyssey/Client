use super::Outcome;
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub fn preimage(adapter: &str, inputs: &[(String, Vec<u8>)]) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    frame(
        adapter,
        inputs
            .iter()
            .map(|(label, raw)| (label.as_str(), raw.len(), raw.as_slice())),
        |part| match part {
            FramePart::Header(field) | FramePart::Payload(field) => bytes.extend_from_slice(field),
        },
    )?;
    Ok(bytes)
}

pub(crate) enum FramePart<'a, B> {
    Header(&'a [u8]),
    Payload(B),
}

const FORMAT_TAG: &[u8] = b"structure-model-v1";

#[cfg(target_arch = "wasm32")]
pub(crate) fn framed_size(
    adapter: &str,
    inputs: impl Iterator<Item = (usize, usize)>,
) -> Result<u32, &'static str> {
    // Size = tag + 8-byte adapter length + adapter bytes + 4-byte count + two length-prefixed fields per input.
    let total = FORMAT_TAG
        .len()
        .checked_add(12)
        .and_then(|size| size.checked_add(adapter.len()));
    inputs
        .fold(total, |total, (label, payload)| {
            total.and_then(|size| {
                size.checked_add(16)?
                    .checked_add(label)?
                    .checked_add(payload)
            })
        })
        .and_then(|size| u32::try_from(size).ok())
        .ok_or("Structure fingerprint input is too large")
}

pub(crate) fn frame<'a, B>(
    adapter: &str,
    inputs: impl ExactSizeIterator<Item = (&'a str, usize, B)>,
    mut write: impl FnMut(FramePart<'_, B>),
) -> Result<(), &'static str> {
    let count = u32::try_from(inputs.len()).map_err(|_| "Too many structure inputs")?;
    if adapter.is_empty() || count == 0 {
        return Err("Missing structure adapter or inputs");
    }
    let mut labels = BTreeSet::new();
    write(FramePart::Header(FORMAT_TAG));
    // Each variable field is encoded as its u64 big-endian byte length followed by its raw bytes.
    append(&mut write, adapter.as_bytes());
    write(FramePart::Header(&count.to_be_bytes()));
    for (label, size, raw) in inputs {
        if label.is_empty() || !labels.insert(label) {
            return Err("Invalid or duplicate structure input label");
        }
        append(&mut write, label.as_bytes());
        write(FramePart::Header(&(size as u64).to_be_bytes()));
        write(FramePart::Payload(raw));
    }
    Ok(())
}

fn append<B>(write: &mut impl FnMut(FramePart<'_, B>), field: &[u8]) {
    write(FramePart::Header(&(field.len() as u64).to_be_bytes()));
    write(FramePart::Header(field));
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
