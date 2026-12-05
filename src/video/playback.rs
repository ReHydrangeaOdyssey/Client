use serde_json::{Value, json};

pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    let number = |v: &Value| {
        v.as_f64()
            .filter(|n| n.is_finite())
            .ok_or("Invalid video timing")
    };
    match method {
        "rate" => {
            let numerator = number(&a[0]["framerate_n"])?;
            let denominator = number(&a[0]["framerate_d"])?;
            if numerator <= 0.0 || denominator <= 0.0 {
                return Err("Invalid video frame rate");
            }
            // Frame rate = metadata numerator / denominator.
            Ok(json!(numerator / denominator))
        }
        "timestamp" => {
            let index = number(&a[0])?;
            let rate = number(&a[1])?;
            if index < 0.0 || rate <= 0.0 {
                return Err("Invalid video timing");
            }
            // Packet timestamp in microseconds = round(frame index * 1,000,000 / frame rate).
            Ok(json!((index * 1_000_000.0 / rate).round()))
        }
        "ready" => {
            // Elapsed media microseconds = (clock seconds - origin seconds) * 1,000,000.
            let elapsed = (number(&a[0])? - number(&a[1])?) * 1_000_000.0;
            Ok(json!(number(&a[2])? <= elapsed))
        }
        "audioCodec" => match a[0].as_u64() {
            Some(2) => Ok(json!("adx")),
            Some(4) => Ok(json!("hca")),
            _ => Err("Unsupported USM audio codec"),
        },
        "audioMetadata" => {
            if a[0] != a[2] || a[1] != a[3] {
                return Err("USM audio metadata disagrees with decoded header");
            }
            Ok(Value::Null)
        }
        "keys" => {
            if !a[0].is_null() && !a[0].is_string() {
                return Err("Invalid trusted USM key candidates");
            }
            if !a[1].is_null() && !a[1].is_array() {
                return Err("Invalid trusted USM key candidates");
            }
            let candidates = if a[0].as_str().is_some_and(|s| !s.is_empty()) {
                vec![a[0].clone()]
            } else {
                let mut keys = vec![Value::Null];
                keys.extend(a[1].as_array().into_iter().flatten().cloned());
                keys
            };
            if candidates.iter().any(|k| {
                !k.is_null()
                    && !k
                        .as_str()
                        .is_some_and(|s| s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            }) {
                return Err("Invalid trusted USM key candidates");
            }
            Ok(json!(candidates))
        }
        "enqueue" => {
            let frames = a[0].as_array().ok_or("Invalid video queue")?;
            if frames.len() >= 8 {
                return Err("USM display queue overflow");
            }
            let timestamp = number(&a[1])?;
            Ok(json!(
                frames
                    .iter()
                    .position(|f| f.as_f64().is_some_and(|t| t > timestamp))
                    .unwrap_or(frames.len())
            ))
        }
        _ => Err("Unknown video playback operation"),
    }
}
