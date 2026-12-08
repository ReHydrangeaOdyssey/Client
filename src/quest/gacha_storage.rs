use super::data::U64Decimal;
use crate::assets::gacha_source::Currency;
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CURRENCY_SHORTAGE: &str = "Insufficient Gacha currency";
const INVENTORY_SHORTAGE: &str = "Insufficient Gacha inventory slots";
const PENDING_REWARD: &str = "先にQuestの報酬を確認してください";
const QUOTE_CHANGED: &str = "ガチャの消費条件が変わりました。";

#[cfg(target_arch = "wasm32")]
pub(crate) fn error_code(error: &str) -> Option<&'static str> {
    match error {
        CURRENCY_SHORTAGE => Some("GACHA_CURRENCY_INSUFFICIENT"),
        INVENTORY_SHORTAGE => Some("GACHA_INVENTORY_FULL"),
        PENDING_REWARD => Some("GACHA_QUEST_REWARD_PENDING"),
        QUOTE_CHANGED => Some("GACHA_QUOTE_CHANGED"),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DrawCommit {
    operation_id: u64,
    currency: Currency,
    time_us: U64Decimal,
    seed: U64Decimal,
    player_id: U64Decimal,
    gacha_id: u32,
    manifest_sha256: String,
    game_assets_commit: String,
    table_path: String,
    table_sha256: String,
    character_ids: Vec<u32>,
}

struct DrawCapacity {
    item: String,
    cost: u32,
    available: u64,
    balance: u64,
    free_slots: usize,
    free: Vec<usize>,
}

fn capacity(state: &Value, currency: Currency, draws: u32) -> Result<DrawCapacity, &'static str> {
    let inventory = super::storage::economy_inventory(state)?;
    let (item, cost) = currency
        .cost(draws)
        .map_err(|_| "Invalid Gacha draw count")?;
    let item = item.to_string();
    // The post-draw balance is the committed balance minus the full operation cost.
    let available = state["balances"][&item].as_u64().ok_or(CURRENCY_SHORTAGE)?;
    let balance = available
        .checked_sub(u64::from(cost))
        .ok_or(CURRENCY_SHORTAGE)?;
    let mut free: Vec<_> = inventory
        .as_array()
        .ok_or("Invalid Gacha inventory")?
        .iter()
        .enumerate()
        .filter_map(|(index, item)| item.is_null().then_some(index))
        .collect();
    let free_slots = free.len();
    if free_slots < draws as usize {
        return Err(INVENTORY_SHORTAGE);
    }
    free.truncate(draws as usize);
    Ok(DrawCapacity {
        item,
        cost,
        available,
        balance,
        free_slots,
        free,
    })
}

pub(super) fn preflight(state: &Value, args: &Value) -> Result<Value, &'static str> {
    if super::storage::pending(state)? {
        return Err(PENDING_REWARD);
    }
    let currency = serde_json::from_value(args[0].clone()).map_err(|_| "Invalid Gacha currency")?;
    let draws = args[1]
        .as_u64()
        .and_then(|draws| u32::try_from(draws).ok())
        .ok_or("Invalid Gacha draw count")?;
    let capacity = capacity(state, currency, draws)?;
    advance(&state["offline_balance_revision"]).map_err(|_| "Gacha balance revision exhausted")?;
    advance(&state["inventory_revision"]).map_err(|_| "Gacha inventory revision exhausted")?;
    if args[3].is_null() {
        next_id(state, "next_gacha_operation_id")?.ok_or("Gacha operation IDs exhausted")?;
    } else if !issued(state, args[3].as_u64().unwrap_or_default())? {
        return Err("Gacha operation was not issued");
    }
    owned_ids(state, draws)?;
    let quote = json!({"currency_item":capacity.item,"cost":capacity.cost,
        "balance":capacity.available,"free_slots":capacity.free_slots});
    if !args[2].is_null() && args[2] != quote {
        return Err(QUOTE_CHANGED);
    }
    Ok(quote)
}

pub(super) fn stored_time(value: &Value) -> Result<u64, &'static str> {
    if let Some(value) = value.as_u64().filter(|value| *value <= MAX_SAFE_INTEGER) {
        return Ok(value);
    }
    serde_json::from_value::<U64Decimal>(value.clone())
        .map(|value| value.0)
        .map_err(|_| "Invalid saved Gacha time")
}

pub(super) fn next_time(state: &Value, milliseconds: &Value) -> Result<Value, &'static str> {
    let milliseconds = milliseconds.as_f64().ok_or("Invalid Gacha clock")?;
    // Observed epoch microseconds = floor(epoch milliseconds × 1,000).
    let observed = (milliseconds * 1_000.0).floor();
    if milliseconds < 0.0 || !(0.0..=MAX_SAFE_INTEGER as f64).contains(&observed) {
        return Err("Invalid Gacha clock");
    }
    let previous = stored_time(&state["last_gacha_time_us"])?;
    // The committed clock advances even when two observations are equal or the clock goes backward.
    let next = previous
        .checked_add(1)
        .ok_or("Gacha clock exhausted")?
        .max(observed as u64);
    Ok(json!(U64Decimal(next)))
}

pub(super) fn player_id(player: &Value) -> Result<U64Decimal, &'static str> {
    let player = U64Decimal::deserialize(player).map_err(|_| "Invalid offline draw PlayerID")?;
    if player.0 == u64::MAX {
        return Err("Invalid offline draw PlayerID");
    }
    Ok(player)
}

pub(crate) fn seed(time: &Value, player: &Value) -> Result<Value, &'static str> {
    let time = U64Decimal::deserialize(time).map_err(|_| "Invalid offline draw time")?;
    let player = player_id(player)?;
    // Draw seed = accepted epoch microseconds XOR the captured PlayerID.
    Ok(json!(U64Decimal(time.0 ^ player.0)))
}

pub(super) fn receipt(state: &Value, id: &Value) -> Result<Value, &'static str> {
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

fn validate_receipt(key: &str, receipt: &Value) -> Result<(u64, u64), &'static str> {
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

fn valid_table_origin(value: &Value, currency: Currency) -> bool {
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

pub(super) fn latest_receipt(state: &Value) -> Result<Value, &'static str> {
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

fn advance(current: &Value) -> Result<u64, &'static str> {
    // The next ID or revision is the last stored counter plus one.
    current
        .as_u64()
        .filter(|value| *value < MAX_SAFE_INTEGER)
        .map(|value| value + 1)
        .ok_or("Gacha counter exhausted")
}

pub(super) fn next_id(state: &Value, key: &str) -> Result<Option<u64>, &'static str> {
    match state.get(key) {
        Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .filter(|id| (1..=MAX_SAFE_INTEGER).contains(id))
            .map(Some)
            .ok_or("Invalid Gacha ID counter"),
        None => Err("Missing Gacha ID counter"),
    }
}

fn after_id(id: u64) -> Option<u64> {
    // The successor of the last representable ID is the durable exhausted state.
    (id < MAX_SAFE_INTEGER).then(|| id + 1)
}

fn owned_ids(state: &Value, draws: u32) -> Result<u64, &'static str> {
    let next = next_id(state, "next_owned_instance_id")?.ok_or("Gacha owned IDs exhausted")?;
    // Available IDs = MAX_SAFE_ID - next + 1, including the last valid ID.
    if MAX_SAFE_INTEGER - next + 1 < u64::from(draws) {
        return Err("Insufficient Gacha owned IDs");
    }
    Ok(next)
}

fn issued(state: &Value, id: u64) -> Result<bool, &'static str> {
    Ok((1..=MAX_SAFE_INTEGER).contains(&id)
        && next_id(state, "next_gacha_operation_id")?.is_none_or(|next| id < next))
}

pub(super) fn allocate(state: &mut Value) -> Result<Value, &'static str> {
    super::storage::economy_inventory(state)?;
    let current =
        next_id(state, "next_gacha_operation_id")?.ok_or("Gacha operation IDs exhausted")?;
    state["next_gacha_operation_id"] = json!(after_id(current));
    Ok(json!(current))
}

pub(super) fn commit(state: &mut Value, data: &Value) -> Result<Value, &'static str> {
    super::storage::economy_inventory(state)?;
    let draw: DrawCommit =
        serde_json::from_value(data.clone()).map_err(|_| "Invalid Gacha result")?;
    let key = draw.operation_id.to_string();
    if let Some(receipt) = state["gacha_receipts"].get(&key) {
        validate_receipt(&key, receipt)?;
        return Ok(receipt.clone());
    }
    if !issued(state, draw.operation_id)? {
        return Err("Gacha operation was not issued");
    }
    if super::storage::pending(state)? {
        return Err("先にQuestの報酬を確認してください");
    }
    if draw.player_id.0 == u64::MAX
        || draw.gacha_id != 0
        // The recorded seed must equal the bitwise XOR of the recorded time and player ID.
        || draw.seed.0 != (draw.time_us.0 ^ draw.player_id.0)
        || !crate::assets::browser_policy::hash(&data["manifest_sha256"])
        || !crate::assets::browser_policy::hash(&data["table_sha256"])
        || !valid_table_origin(data, draw.currency)
        || draw.time_us.0 <= stored_time(&state["last_gacha_time_us"])?
    {
        return Err("Invalid Gacha result identity");
    }
    if let Some(reason) = draw
        .character_ids
        .iter()
        .find_map(|&id| crate::assets::character_source::character_id_error(id))
    {
        return Err(reason);
    }
    let draws = u32::try_from(draw.character_ids.len()).map_err(|_| "Invalid Gacha draw count")?;
    let DrawCapacity {
        item,
        balance,
        free,
        ..
    } = capacity(state, draw.currency, draws)?;
    let balance_revision = advance(&state["offline_balance_revision"])?;
    let inventory_revision = advance(&state["inventory_revision"])?;
    let mut instance_ids = (owned_ids(state, draws)?..=MAX_SAFE_INTEGER).take(draws as usize);
    let mut awarded = Vec::with_capacity(free.len());
    for ((index, character_id), next_instance) in free
        .into_iter()
        .zip(draw.character_ids)
        .zip(instance_ids.by_ref())
    {
        let instance = json!({"owned_instance_id":next_instance,"character_id":character_id});
        state["owned_characters"][index] = instance.clone();
        awarded.push(instance);
    }
    let receipt = json!({"gacha_operation_id":draw.operation_id,"seed":draw.seed,
        "currency":draw.currency,"gacha_id":draw.gacha_id,"player_id":draw.player_id,
        "manifest_sha256":draw.manifest_sha256,
        "game_assets_commit":draw.game_assets_commit,"table_path":draw.table_path,
        "table_sha256":draw.table_sha256,"time_us":draw.time_us,"awarded":awarded,
        "offline_balance_revision":balance_revision,"inventory_revision":inventory_revision});
    state["balances"][item] = json!(balance);
    state["offline_balance_revision"] = json!(balance_revision);
    state["inventory_revision"] = json!(inventory_revision);
    let last = awarded
        .last()
        .and_then(|award| award["owned_instance_id"].as_u64());
    state["next_owned_instance_id"] = json!(last.and_then(after_id));
    state["last_gacha_time_us"] = json!(draw.time_us);
    state["gacha_receipts"][key] = receipt.clone();
    Ok(receipt)
}
