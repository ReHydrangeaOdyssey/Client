use super::{applied, count, integer, pending};
use crate::quest::{checkpoint, party};
use serde_json::{Value, json};

pub(crate) const UNSUPPORTED_CHECKPOINT_SCHEMA: &str =
    "Unsupported checkpoint schema; saved data was preserved";

pub(super) fn parse_checkpoint(text: &Value) -> Result<Value, &'static str> {
    crate::serialization::json::parse(text.as_str().ok_or("不正な再開データです")?)
        .map_err(|_| "再開データが破損しています。保存データを保持しました。")
}
fn check_checkpoint_successor(
    text: &Value,
    next: &Value,
    previous_text: &Value,
) -> Result<(), &'static str> {
    let next_wave = next["resume_wave_index"]
        .as_u64()
        .ok_or("Invalid Wave index")?;
    if previous_text.is_null() {
        return if next_wave == 1 {
            Ok(())
        } else {
            Err("最初のWaveの保存データがありません")
        };
    }
    let previous = parse_checkpoint(previous_text)?;
    checkpoint::validate_scheduling(&previous)?;
    if previous["schema_version"] != next["schema_version"]
        || previous["quest_run_id"] != next["quest_run_id"]
        || previous["quest_id"] != next["quest_id"]
    {
        return Err("別のQuestの再開データを保持しました");
    }
    let previous_wave = previous["resume_wave_index"]
        .as_u64()
        .ok_or("Invalid saved Wave index")?;
    if previous_text == text {
        return Ok(());
    }
    if previous_wave.checked_add(1) != Some(next_wave) {
        return Err("保存済みのWaveから順番どおりに進んでいません");
    }
    for key in [
        "quest_initial_seed",
        "formation_fingerprint_sha256",
        "quest_definition_fingerprint_sha256",
        "calculation_master_fingerprints",
        "display_metadata_fingerprints",
        "party_snapshot",
        "party_revision",
        "wave_plans",
        "final_wave_guaranteed_drop_reserved",
    ] {
        if previous.get(key).is_none() || previous[key] != next[key] {
            return Err("Quest開始時に固定した情報が保存済みデータと一致しません");
        }
    }
    checkpoint::validate_drop_carryover(&previous, next)
}

pub(super) fn recovery(state: &Value, a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    let run = count(&snapshot["quest_run_id"])
        .ok_or("再開データが破損しています。保存データを保持しました。")?;
    let result = &state["results"][run.to_string()];
    if result.is_null() && applied(state, run)? {
        return Err("Deleted completed Quest cannot resume".into());
    }
    let answer = if result["result_finalized"] == true {
        if snapshot["quest_id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .is_none()
            || snapshot["quest_id"] != result["quest_id"]
        {
            return Err("確定した結果と再開データのQuest IDが一致しません。".into());
        }
        if result["outcome"] == "defeat" {
            if snapshot["resume_wave_index"] != result["wave_index"] {
                return Err("確定した敗北結果と再開データのWaveが一致しません。".into());
            }
            if snapshot["schema_version"] != json!(checkpoint::SCHEMA_VERSION) {
                return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
            }
            checkpoint::validate_scheduling(&snapshot)?;
            json!({"kind":"defeat_confirmation","result":result,"checkpoint":a[0],"party":{
                "schema_version":party::SCHEMA_VERSION,"revision":snapshot["party_revision"],
                "formation_id":snapshot["party_snapshot"]["formation_id"],"members":snapshot["party_snapshot"]["members"]
            }})
        } else {
            json!({"kind":"completed","result":result})
        }
    } else {
        let version = snapshot["schema_version"]
            .as_u64()
            .ok_or("再開データが破損しています。保存データを保持しました。")?;
        if version != u64::from(checkpoint::SCHEMA_VERSION) {
            return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
        }
        checkpoint::validate_scheduling(&snapshot)?;
        json!({"kind":"resume_confirmation","checkpoint":a[0]})
    };
    Ok(answer)
}

pub(super) fn can_save(state: &Value, a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    if snapshot["schema_version"].as_u64() != Some(u64::from(checkpoint::SCHEMA_VERSION)) {
        return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
    }
    checkpoint::validate_scheduling(&snapshot)?;
    let run = count(&snapshot["quest_run_id"])
        .filter(|r| *r < integer(&state["next_run_id"]).unwrap_or(0))
        .ok_or("未採番のQuestRunIDです")?;
    if pending(state)?
        || applied(state, run)?
        || state["results"][run.to_string()]["result_finalized"] == true
    {
        return Err("確定したQuest結果があるため戦闘データを更新できません".into());
    }
    check_checkpoint_successor(&a[0], &snapshot, &a[1])?;
    Ok(Value::Null)
}

pub(super) fn matches_checkpoint(a: &Value) -> Result<Value, String> {
    let snapshot = parse_checkpoint(&a[0])?;
    if snapshot["quest_run_id"] != a[1]
        || (!a[2].is_null()
            && (snapshot["quest_id"] != a[2]["quest_id"]
                || snapshot["resume_wave_index"] != a[2]["wave_index"]))
    {
        return Err("別のQuestの保存データです".into());
    }
    Ok(Value::Null)
}
