use super::{issued, seed};
use crate::assets::gacha_source::{Currency, table_path_parts, valid_draw_count};
use crate::assets::release_source::commit_sha;
use crate::serialization::value::positive_safe_u64;
use serde::Deserialize;
use serde_json::{Value, json};

pub(in crate::quest) fn receipt(state: &Value, id: &Value) -> Result<Value, &'static str> {
    let id = positive_safe_u64(id).ok_or("Invalid Gacha operation ID")?;
    let ledger = state["gacha_receipts"]
        .as_object()
        .ok_or("Invalid Gacha receipt ledger")?;
    let key = id.to_string();
    let Some(receipt) = ledger.get(&key) else {
        if !issued(state, id)? {
            return Err("Gacha operation was not issued");
        }
        return Ok(Value::Null);
    };
    validate_receipt(&key, receipt)?;
    Ok(receipt.clone())
}

pub(super) fn validate_receipt(key: &str, receipt: &Value) -> Result<(u64, u64), &'static str> {
    let id = positive_safe_u64(&receipt["gacha_operation_id"])
        .filter(|id| id.to_string() == key)
        .ok_or("Invalid Gacha receipt identity")?;
    let revision = positive_safe_u64(&receipt["inventory_revision"])
        .ok_or("Invalid Gacha receipt revision")?;
    if positive_safe_u64(&receipt["offline_balance_revision"]).is_none() {
        return Err("Invalid Gacha receipt revision");
    }
    let currency = Currency::deserialize(&receipt["currency"])
        .map_err(|_| "Invalid Gacha receipt currency")?;
    // Previously committed receipts retain their results when provenance fields were absent.
    let has_origin =
        receipt.get("table_path").is_some() || receipt.get("game_assets_commit").is_some();
    if (has_origin && !valid_table_origin(receipt, currency))
        || receipt["gacha_id"].as_u64() != Some(0)
        || seed(&receipt["time_us"], &receipt["player_id"])? != receipt["seed"]
        || !crate::assets::browser_policy::hash(&receipt["manifest_sha256"])
        || !crate::assets::browser_policy::hash(&receipt["table_sha256"])
    {
        return Err("Invalid Gacha receipt provenance");
    }
    let awards = receipt["awarded"]
        .as_array()
        .filter(|awards| u32::try_from(awards.len()).is_ok_and(valid_draw_count))
        .ok_or("Invalid Gacha receipt awards")?;
    let mut instance_ids = std::collections::BTreeSet::new();
    for award in awards {
        if award["character_id"]
            .as_u64()
            .is_none_or(|id| id >= u64::from(u32::MAX))
            || positive_safe_u64(&award["owned_instance_id"])
                .is_none_or(|id| !instance_ids.insert(id))
        {
            return Err("Invalid Gacha receipt award identity");
        }
    }
    Ok((revision, id))
}

pub(super) fn valid_table_origin(value: &Value, currency: Currency) -> bool {
    value["table_path"].as_str().and_then(table_path_parts) == Some((currency, "0"))
        && value["game_assets_commit"].as_str().is_some_and(commit_sha)
}

pub(in crate::quest) fn latest_receipt(state: &Value) -> Result<Value, &'static str> {
    Ok(visit_receipts(state, |_| {})?
        .cloned()
        .unwrap_or(Value::Null))
}

pub(in crate::quest) fn history(state: &Value) -> Result<Value, &'static str> {
    let mut ids = Vec::new();
    let latest = visit_receipts(state, |id| ids.push(id))?;
    ids.sort_unstable_by_key(|id| std::cmp::Reverse(*id));
    Ok(json!({"ids":ids,"latest":latest}))
}

fn visit_receipts(
    state: &Value,
    mut visit: impl FnMut(u64),
) -> Result<Option<&Value>, &'static str> {
    let ledger = state["gacha_receipts"]
        .as_object()
        .ok_or("Invalid Gacha receipt ledger")?;
    let mut latest = None;
    for (key, receipt) in ledger {
        let (_, id) = validate_receipt(key, receipt)?;
        visit(id);
        if latest.is_none_or(|(latest_id, _)| id > latest_id) {
            latest = Some((id, receipt));
        }
    }
    Ok(latest.map(|(_, receipt)| receipt))
}
