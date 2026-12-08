use super::{MAX_SAFE_INTEGER, issued, seed};
use crate::assets::gacha_source::Currency;
use serde::Deserialize;
use serde_json::Value;

pub(in crate::quest) fn receipt(state: &Value, id: &Value) -> Result<Value, &'static str> {
    let id = id
        .as_u64()
        .filter(|id| (1..=MAX_SAFE_INTEGER).contains(id))
        .ok_or("Invalid Gacha operation ID")?;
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
    let id = receipt["gacha_operation_id"]
        .as_u64()
        .filter(|id| (1..=MAX_SAFE_INTEGER).contains(id) && id.to_string() == key)
        .ok_or("Invalid Gacha receipt identity")?;
    let revision = receipt["inventory_revision"]
        .as_u64()
        .filter(|revision| (1..=MAX_SAFE_INTEGER).contains(revision))
        .ok_or("Invalid Gacha receipt revision")?;
    if !receipt["offline_balance_revision"]
        .as_u64()
        .is_some_and(|revision| (1..=MAX_SAFE_INTEGER).contains(&revision))
    {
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
        .filter(|awards| matches!(awards.len(), 1 | 10))
        .ok_or("Invalid Gacha receipt awards")?;
    let mut instance_ids = std::collections::BTreeSet::new();
    for award in awards {
        if award["character_id"]
            .as_u64()
            .is_none_or(|id| id >= u64::from(u32::MAX))
            || award["owned_instance_id"]
                .as_u64()
                .is_none_or(|id| !(1..=MAX_SAFE_INTEGER).contains(&id) || !instance_ids.insert(id))
        {
            return Err("Invalid Gacha receipt award identity");
        }
    }
    Ok((revision, id))
}

pub(super) fn valid_table_origin(value: &Value, currency: Currency) -> bool {
    let path = match currency {
        Currency::HolyStone => "./assets/gacha/gacha_rare_0.json",
        Currency::KnightPoint => "./assets/gacha/gacha_normal_0.json",
    };
    value["table_path"] == path
        && value["game_assets_commit"].as_str().is_some_and(|sha| {
            sha.len() == 40
                && sha
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

pub(in crate::quest) fn latest_receipt(state: &Value) -> Result<Value, &'static str> {
    let ledger = state["gacha_receipts"]
        .as_object()
        .ok_or("Invalid Gacha receipt ledger")?;
    let mut latest = None;
    for (key, receipt) in ledger {
        let order = validate_receipt(key, receipt)?;
        if latest
            .as_ref()
            .is_none_or(|(latest_order, _)| order > *latest_order)
        {
            latest = Some((order, receipt));
        }
    }
    Ok(latest.map_or(Value::Null, |(_, receipt)| receipt.clone()))
}
