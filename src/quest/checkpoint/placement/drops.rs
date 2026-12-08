use super::{PlannedEnemy, WavePlan};
use crate::quest::checkpoint::{DropHistory, drop_runtime};
use crate::quest::data::{F32Bits, MAX_DROP_SLOTS, MAX_OFFLINE_AMOUNT};
use crate::quest::metadata::Metadata;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

struct Enemy<'a> {
    plan: &'a PlannedEnemy,
    eligible_for_reservation: bool,
    evaluated: bool,
    last_drop_item_id: u32,
}

pub(super) fn validate(
    snapshot: &Value,
    plans: &[WavePlan],
    metadata: &Metadata,
    resume: u32,
) -> Result<DropHistory, String> {
    let final_wave = plans.last().ok_or("Missing final Quest Wave")?.wave_index;
    let mut enemies = BTreeMap::new();
    for plan in plans {
        for enemy in &plan.enemies {
            let object_type = metadata
                .enemy(enemy.identity.enemy_id)
                .map(|enemy| enemy.objecttype);
            let eligible_for_reservation = match object_type {
                Some(object) if drop_runtime::allows_guaranteed_drop(object) => {
                    plan.wave_index == final_wave
                }
                Some(1) => false,
                _ => return Err("Missing or invalid Quest enemy object type".into()),
            };
            enemies.insert(
                (plan.wave_index, enemy.identity.formation_slot_id),
                Enemy {
                    plan: enemy,
                    eligible_for_reservation,
                    evaluated: false,
                    last_drop_item_id: 0,
                },
            );
        }
    }

    let history = DropHistory::deserialize(snapshot).map_err(|error| error.to_string())?;
    let reserved = enemies.values().any(|enemy| {
        enemy.eligible_for_reservation && drop_runtime::has_guaranteed_drop(enemy.plan)
    });
    if history.final_wave_guaranteed_drop_reserved != reserved
        || history.drop_slot_count != history.drop_results.len()
        || history.drop_slot_count > MAX_DROP_SLOTS
    {
        return Err("Invalid Quest checkpoint drop reservation or slot count".into());
    }
    for record in &history.drop_evaluated_enemies {
        let key = (record.wave_index, record.enemy_position);
        let enemy = enemies
            .get_mut(&key)
            .filter(|enemy| record.wave_index <= resume && !enemy.evaluated)
            .ok_or("Invalid or duplicate Quest evaluated enemy")?;
        enemy.evaluated = true;
    }
    validate_initial_zero_hp(&snapshot["enemy_states"], &enemies, resume)?;
    validate_results(&history, &mut enemies, reserved)?;
    Ok(history)
}

fn validate_initial_zero_hp(
    states: &Value,
    enemies: &BTreeMap<(u32, u8), Enemy<'_>>,
    resume: u32,
) -> Result<(), String> {
    let states = states
        .as_array()
        .ok_or("Missing saved Quest enemy states")?;
    for enemy in states {
        let hp = F32Bits::deserialize(&enemy["state"]["hp"]).map_err(|error| error.to_string())?;
        let position =
            u8::deserialize(&enemy["formation_slot_id"]).map_err(|error| error.to_string())?;
        let evaluated = enemies
            .get(&(resume, position))
            .is_some_and(|enemy| enemy.evaluated);
        match (hp.value() == 0.0, evaluated) {
            (true, false) => {
                return Err(format!(
                    "Missing initial HP-zero reward entry for Wave {resume}, slot {position}"
                ));
            }
            (false, true) => {
                return Err(format!(
                    "Unexpected reward entry for a living initial enemy in Wave {resume}, slot {position}"
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_results(
    history: &DropHistory,
    enemies: &mut BTreeMap<(u32, u8), Enemy<'_>>,
    reserved: bool,
) -> Result<(), String> {
    let invalid = "Invalid Quest checkpoint drop result";
    let mut latest_wave = 0;
    let mut claimed = false;
    for (index, result) in history.drop_results.iter().enumerate() {
        let key = (result.wave_index, result.enemy_position);
        let enemy = enemies
            .get_mut(&key)
            .filter(|enemy| enemy.evaluated)
            .ok_or(invalid)?;
        let drop = enemy
            .plan
            .drop
            .get(&result.item_id.to_string())
            .ok_or(invalid)?;
        // IDs must increase per enemy, starting above the initial sentinel of zero.
        if result.wave_index < latest_wave
            || result.item_id <= enemy.last_drop_item_id
            || !(1..=MAX_OFFLINE_AMOUNT).contains(&result.count)
            || result.count != drop.count
            || !(drop.probability > 0.0 && drop.probability <= 1.0)
        {
            return Err(invalid.into());
        }
        enemy.last_drop_item_id = result.item_id;
        latest_wave = result.wave_index;
        claimed |= enemy.eligible_for_reservation && drop_runtime::is_guaranteed(drop.probability);
        if index >= drop_runtime::drop_slot_limit(reserved, claimed) {
            return Err("Quest checkpoint used the reserved slot for a general drop".into());
        }
    }
    if claimed != history.final_wave_guaranteed_drop_claimed {
        return Err("Quest checkpoint guaranteed drop claim mismatch".into());
    }
    Ok(())
}
