use serde_json::Value;

const VOLUME_KINDS: [&str; 3] = ["bgm", "se", "voice"];

pub fn parse_volumes(text: &str) -> Result<Value, &'static str> {
    let volumes: Value = serde_json::from_str(text).map_err(|_| "invalid_audio_settings_json")?;
    let valid = volumes.as_object().is_some_and(|object| {
        object.len() == VOLUME_KINDS.len()
            && VOLUME_KINDS.iter().all(|kind| {
                object
                    .get(*kind)
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value.fract() == 0.0 && (0.0..=100.0).contains(&value))
            })
    });
    if !valid {
        return Err("音量設定の形式が不正です。");
    }
    Ok(volumes)
}
