use super::Outcome;
use serde_json::{Value, json};

pub fn select(input: &Value) -> Outcome {
    let error = "Resolved attack effect inputs required";
    if input["hasTarget"].as_bool().ok_or(error)? {
        // An existing individual target retains the already selected motion/effect/timing.
        return Ok(json!({"reuse":true}));
    }
    let effect = input["animationEffect"]
        .as_i64()
        .and_then(|v| i32::try_from(v).ok())
        .ok_or(error)?;
    let boss = input["bossType"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .ok_or(error)?;
    let tray = input["trayType"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .ok_or(error)?;
    let side = match input["side"].as_str() {
        Some("LEFT") => "l",
        Some("RIGHT") => "r",
        _ => return Err(error),
    };
    let special = boss > 1 && tray > 4;
    let suffix = if effect > 0 && special { "b" } else { side };
    let effect = if effect > 0 { effect } else { 11 };
    Ok(
        json!({"reuse":false,"motion":if special {"attack2"} else {"attack"},
        "effect":format!("effect_hit_{effect:02}_{suffix}")}),
    )
}
