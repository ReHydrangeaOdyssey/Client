use super::reward_totals::GOLD_ITEM_ID;
use serde_json::{Value, json};

const MAX_SAFE: u64 = super::data::MAX_OFFLINE_AMOUNT;

pub fn initial_state(sources: &crate::assets::game_assets::Sources) -> Result<Value, &'static str> {
    if sources.characters.is_empty()
        || ["1", "2", "3", "4"]
            .iter()
            .any(|id| !sources.items.contains_key(*id))
    {
        return Err("Validated Character and OfflineItem masters are required");
    }
    let characters: Vec<_> = sources
        .characters
        .iter()
        .filter(|(_, c)| c.bp == 0)
        .map(|(id, _)| *id)
        .collect();
    let capacity = crate::assets::gacha_source::OWNERSHIP_LIMIT as usize;
    if characters.len() > capacity {
        return Err("Initial ownership exceeds capacity");
    }
    let mut owned = vec![Value::Null; capacity];
    for (index, id) in characters.iter().enumerate() {
        // Ascending Character IDs receive consecutive instance IDs, starting at one.
        owned[index] = json!({"owned_instance_id":index + 1,"character_id":id});
    }
    Ok(
        json!({"initialized":true,"next_run_id":1,"offline_balance_revision":0,
        "balances":{"1":0,"2":0,"3":0,"4":0},"results":{},"applied_runs":[],
        "episode_pt_by_character_id":{},"gacha_receipts":{},"owned_characters":owned,
        "next_owned_instance_id":characters.len() + 1,"inventory_revision":0,
        "next_gacha_operation_id":1,"last_gacha_time_us":"0"}),
    )
}
fn integer(v: &Value) -> Option<u64> {
    v.as_u64().filter(|v| *v <= MAX_SAFE)
}
fn count(v: &Value) -> Option<u64> {
    integer(v).filter(|v| *v > 0)
}
pub fn economy_inventory(state: &Value) -> Result<&Value, &'static str> {
    let error = "オフライン経済の保存データが不正です。";
    if state["initialized"] != true
        || ["1", "2", "3", "4"]
            .iter()
            .any(|id| integer(&state["balances"][*id]).is_none())
        || integer(&state["offline_balance_revision"]).is_none()
        || integer(&state["inventory_revision"]).is_none()
        || count(&state["next_run_id"]).is_none()
        || super::gacha_storage::next_id(state, "next_gacha_operation_id").is_err()
        || super::gacha_storage::stored_time(&state["last_gacha_time_us"]).is_err()
        || !state["gacha_receipts"].is_object()
    {
        return Err(error);
    }
    results(state)?;
    applied(state, 0)?;
    episode_points(&state["episode_pt_by_character_id"])?;
    let next = super::gacha_storage::next_id(state, "next_owned_instance_id")?;
    let inventory = &state["owned_characters"];
    let entries = inventory
        .as_array()
        .filter(|entries| entries.len() == crate::assets::gacha_source::OWNERSHIP_LIMIT as usize)
        .ok_or(error)?;
    let mut ids = std::collections::BTreeSet::new();
    for entry in entries.iter().filter(|entry| !entry.is_null()) {
        if count(&entry["owned_instance_id"])
            .is_none_or(|id| next.is_some_and(|next| id >= next) || !ids.insert(id))
            || entry["character_id"]
                .as_u64()
                .is_none_or(|id| id >= u64::from(u32::MAX))
        {
            return Err(error);
        }
    }
    Ok(inventory)
}
fn episode_points(value: &Value) -> Result<&serde_json::Map<String, Value>, &'static str> {
    let points = value.as_object().ok_or("Invalid Episode Pt details")?;
    if points.iter().any(|(key, value)| {
        !key.parse::<u32>()
            .is_ok_and(|id| id != u32::MAX && id.to_string() == *key)
            || integer(value).is_none()
    }) {
        return Err("Invalid Episode Pt details");
    }
    Ok(points)
}
fn results(state: &Value) -> Result<&serde_json::Map<String, Value>, &'static str> {
    state["results"].as_object().ok_or("保存データが不正です")
}
pub(super) fn pending(state: &Value) -> Result<bool, &'static str> {
    Ok(results(state)?
        .values()
        .any(|v| v["outcome"] != "defeat" && v["reward_receipt_acknowledged"] != true))
}

fn finalize_defeat(state: &mut Value, identity: &Value) -> Result<Value, &'static str> {
    let run = count(&identity["quest_run_id"])
        .filter(|run| *run < integer(&state["next_run_id"]).unwrap_or(0))
        .ok_or("不正なQuest敗北結果です")?;
    let quest = identity["quest_id"]
        .as_u64()
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("不正なQuest敗北結果です")?;
    let wave = count(&identity["wave_index"])
        .and_then(|id| u32::try_from(id).ok())
        .ok_or("不正なQuest敗北結果です")?;
    let key = run.to_string();
    let result = json!({"quest_run_id":run,"quest_id":quest,"wave_index":wave,
        "result_finalized":true,"outcome":"defeat"});
    let existing = results(state)?.get(&key);
    if existing == Some(&result) {
        return Ok(result);
    }
    if existing.is_some() || applied(state, run)? {
        return Err("確定済み結果と一致しません");
    }
    state["results"][key] = result.clone();
    Ok(result)
}
fn applied(state: &Value, run: u64) -> Result<bool, &'static str> {
    let ledger = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    if ledger.iter().any(|v| count(v).is_none()) {
        return Err("Invalid applied Run ledger");
    }
    Ok(ledger.contains(&json!(run)))
}
fn reward_items<'a>(
    fixed: &'a Value,
    drops: &'a Value,
    gold: &'a Value,
) -> Result<impl Iterator<Item = &'a Value>, &'static str> {
    let error = "不正な報酬明細です";
    let fixed = fixed.as_array().ok_or(error)?;
    let drops = drops
        .as_array()
        .filter(|drops| drops.len() <= 4)
        .ok_or(error)?;
    let items = fixed.iter().chain(drops);
    if items.clone().any(|item| {
        count(&item["item_id"])
            .is_none_or(|id| id > u64::from(u32::MAX) || id == u64::from(GOLD_ITEM_ID))
            || count(&item["count"]).is_none()
    }) || (!gold.is_null()
        && (gold["item_id"] != GOLD_ITEM_ID || count(&gold["count"]).is_none()))
    {
        return Err(error);
    }
    Ok(items.chain((!gold.is_null()).then_some(gold)))
}

fn reward_totals(
    fixed: &Value,
    drops: &Value,
    gold: &Value,
) -> Result<std::collections::BTreeMap<u64, u64>, &'static str> {
    let mut totals = std::collections::BTreeMap::<u64, u64>::new();
    for line in reward_items(fixed, drops, gold)? {
        let id = count(&line["item_id"]).ok_or("Invalid reward Item ID")?;
        let amount = count(&line["count"]).ok_or("Invalid reward count")?;
        let total = totals.entry(id).or_default();
        // Item total = sum of its awarded lines.
        *total = total
            .checked_add(amount)
            .filter(|total| *total <= MAX_SAFE)
            .ok_or("Quest reward total exceeds the amount limit")?;
    }
    Ok(totals)
}

fn offline_balance(state: &Value, id: u64) -> Result<u64, &'static str> {
    match state["balances"].get(id.to_string()) {
        Some(value) => integer(value).ok_or("Offline balance is invalid"),
        None if id > 4 => Ok(0),
        None => Err("Required offline balance is missing"),
    }
}

fn reward_capacity_failure(state: &Value, bounds: &Value) -> Result<Option<Value>, String> {
    let revision = integer(&state["offline_balance_revision"]).ok_or("Invalid balance revision")?;
    if revision >= MAX_SAFE {
        return Ok(Some(json!({"reason":"revision_limit"})));
    }
    let items = bounds["item_amounts"]
        .as_object()
        .ok_or("Quest報酬の上界がありません")?;
    for (key, amount) in items {
        let id = crate::serialization::json::canonical_u32(key)?;
        if id == 0 {
            return Err("Invalid reward Item ID".into());
        }
        let amount = integer(amount).ok_or("不正なQuest報酬の上界です")?;
        let before = offline_balance(state, u64::from(id))?;
        // Required extra headroom = max(0, current amount + reward bound - the amount limit).
        let missing = (before + amount).saturating_sub(MAX_SAFE);
        if missing > 0 {
            return Ok(Some(
                json!({"reason":"item_limit","id":id,"additional_capacity":missing}),
            ));
        }
    }
    let episode = episode_points(&bounds["episode_pt_by_character_id"])?;
    if episode.is_empty() {
        return Err("Quest編成のEpisode Pt上界がありません".into());
    }
    let saved = episode_points(&state["episode_pt_by_character_id"])?;
    for (id, amount) in episode {
        let amount = integer(amount).ok_or("不正なEpisode Pt上界です")?;
        let before = saved.get(id).and_then(integer).unwrap_or(0);
        // Episode Pt uses the same headroom calculation as Item balances.
        let missing = (before + amount).saturating_sub(MAX_SAFE);
        if missing > 0 {
            let id = crate::serialization::json::canonical_u32(id)?;
            return Ok(Some(
                json!({"reason":"episode_limit","id":id,"additional_capacity":missing}),
            ));
        }
    }
    Ok(None)
}

fn validate_gold_breakdown(value: Option<&Value>) -> Result<(), &'static str> {
    let Some(value) = value else { return Ok(()) };
    let invalid = "Invalid Quest Gold breakdown";
    if value.as_object().is_none_or(|fields| fields.len() != 3) {
        return Err(invalid);
    }
    // The unmodified amount is the sum of the three breakdown components.
    let total = ["enemy", "fixed", "drop"]
        .into_iter()
        .try_fold(0, |total, key| {
            integer(&value[key])
                .map(|amount| total + amount)
                .ok_or(invalid)
        })?;
    if total > MAX_SAFE {
        return Err(invalid);
    }
    Ok(())
}

fn finalize(state: &mut Value, a: &Value) -> Result<Value, &'static str> {
    let run = count(&a[0]).ok_or("不正なQuest結果です")?;
    if run >= integer(&state["next_run_id"]).ok_or("不正なQuest結果です")?
        || integer(&a[1]).is_none_or(|v| v > u64::from(u32::MAX))
    {
        return Err("不正なQuest結果です");
    }
    let key = run.to_string();
    let empty = json!({});
    let episode = a.get(4).unwrap_or(&empty);
    let gold = &a[5];
    let breakdown = a.get(6);
    validate_gold_breakdown(breakdown)?;
    episode_points(episode)?;
    reward_totals(&a[2], &a[3], gold)?;
    let existing = &state["results"][&key];
    if !existing.is_null() {
        if existing["outcome"] == "defeat"
            || existing["quest_id"] != a[1]
            || existing["fixed_rewards"] != a[2]
            || existing["drops"] != a[3]
            || existing["gold_reward"] != *gold
            || existing.get("episode_pt_by_character_id").unwrap_or(&empty) != episode
            || existing.get("gold_breakdown") != breakdown
        {
            return Err("確定済み結果と一致しません");
        }
        return Ok(existing.clone());
    }
    if applied(state, run)? {
        return Err("Quest result was deleted; this Run is already applied");
    }
    let mut result = json!({"quest_run_id":run,"quest_id":a[1],"result_finalized":true,"reward_applied":false,
        "reward_receipt_acknowledged":false,"fixed_rewards":a[2],"drops":a[3],
        "gold_reward":gold,"episode_pt_by_character_id":episode});
    if let Some(breakdown) = breakdown {
        result["gold_breakdown"] = breakdown.clone();
    }
    state["results"][&key] = result.clone();
    Ok(result)
}
fn receive(state: &mut Value, run: &Value) -> Result<Value, &'static str> {
    let key = count(run)
        .ok_or("確定したQuest結果がありません")?
        .to_string();
    let mut result = state["results"][&key].clone();
    if result["result_finalized"] != true || result["outcome"] == "defeat" {
        return Err("確定したQuest結果がありません");
    }
    if result["reward_applied"] == true {
        return Ok(result);
    }
    let run = count(run).ok_or("Invalid reward Run")?;
    if applied(state, run)? {
        return Err("Quest Run reward was already applied");
    }
    for (item_id, amount) in reward_totals(
        &result["fixed_rewards"],
        &result["drops"],
        &result["gold_reward"],
    )? {
        let id = item_id.to_string();
        let before = offline_balance(state, item_id)?;
        // New offline balance = committed balance + awarded quantity, bounded by JSON safe integers.
        let balance = before
            .checked_add(amount)
            .filter(|n| *n <= MAX_SAFE)
            .ok_or("所持数の上限です")?;
        state["balances"][&id] = json!(balance);
    }
    if let Some(points) = result.get("episode_pt_by_character_id") {
        let awarded = episode_points(points)?;
        if !awarded.is_empty() {
            episode_points(&state["episode_pt_by_character_id"])?;
            for (id, amount) in awarded {
                let before = state["episode_pt_by_character_id"]
                    .get(id)
                    .and_then(integer)
                    .unwrap_or(0);
                // Character total = previous Episode Pt + this run's finalized Episode Pt.
                let total = before
                    .checked_add(integer(amount).ok_or("Invalid Episode Pt details")?)
                    .filter(|total| *total <= MAX_SAFE)
                    .ok_or("Episode Pt exceeds the safe integer limit")?;
                state["episode_pt_by_character_id"][id] = json!(total);
            }
        }
    }
    let revision = integer(&state["offline_balance_revision"])
        .filter(|n| *n < MAX_SAFE)
        .ok_or("保存世代の上限です")?
        + 1;
    state["offline_balance_revision"] = json!(revision);
    result["offline_balance_revision"] = json!(revision);
    result["reward_applied"] = json!(true);
    state["results"][key] = result.clone();
    state["applied_runs"]
        .as_array_mut()
        .ok_or("Invalid applied Run ledger")?
        .push(json!(run));
    Ok(result)
}
fn recovery_plan(state: &Value, run: &Value) -> Result<Value, &'static str> {
    let id = count(run).ok_or("Invalid reward Run")?;
    let result = &state["results"][id.to_string()];
    let revision = integer(&state["offline_balance_revision"])
        .filter(|revision| *revision < MAX_SAFE)
        .ok_or("保存世代の上限です")?;
    if result["result_finalized"] != true
        || result["reward_applied"] != false
        || applied(state, id)?
    {
        return Err("受取待ちのQuest結果がありません");
    }
    // Required reduction = max(0, current amount + finalized increment - the maximum).
    let shortage = |before: u64, delta: u64| (before + delta).saturating_sub(MAX_SAFE);
    let mut items = Vec::new();
    for (id, delta) in reward_totals(
        &result["fixed_rewards"],
        &result["drops"],
        &result["gold_reward"],
    )? {
        let before = offline_balance(state, id)?;
        let reduction = shortage(before, delta);
        if reduction > 0 {
            items.push(json!({"item_id":id,"before":before,"reduction":reduction}));
        }
    }
    let mut episode = Vec::new();
    if let Some(points) = result.get("episode_pt_by_character_id") {
        let points = episode_points(points)?;
        if !points.is_empty() {
            let saved = episode_points(&state["episode_pt_by_character_id"])?;
            for (id, delta) in points {
                let before = saved.get(id).and_then(integer).unwrap_or(0);
                let reduction =
                    shortage(before, integer(delta).ok_or("Invalid Episode Pt details")?);
                if reduction > 0 {
                    episode.push(json!({"character_id":id.parse::<u32>().map_err(|_| "Invalid Character ID")?,
                        "before":before,"reduction":reduction}));
                }
            }
        }
    }
    if items.is_empty() && episode.is_empty() {
        return Ok(Value::Null);
    }
    Ok(
        json!({"quest_run_id":id,"offline_balance_revision":revision,"items":items,"episode":episode}),
    )
}

fn receive_recovered(
    state: &mut Value,
    run: &Value,
    confirmed: &Value,
) -> Result<Value, &'static str> {
    let key = count(run).ok_or("Invalid reward Run")?.to_string();
    if state["results"][&key]["reward_applied"] == true {
        return receive(state, run);
    }
    let plan = match recovery_plan(state, run) {
        Ok(plan) => plan,
        Err(reason) => return Ok(json!({"read_only":true,"reason":reason})),
    };
    if plan.is_null() || &plan != confirmed {
        return Ok(json!({"recovery_plan_changed":true}));
    }
    for (field, id_field, balances) in [
        ("items", "item_id", "balances"),
        ("episode", "character_id", "episode_pt_by_character_id"),
    ] {
        for entry in plan[field]
            .as_array()
            .ok_or("Invalid reward recovery plan")?
        {
            let id = integer(&entry[id_field]).ok_or("Invalid reward recovery ID")?;
            let before = integer(&entry["before"]).ok_or("Invalid reward recovery balance")?;
            let reduction =
                count(&entry["reduction"]).ok_or("Invalid reward recovery reduction")?;
            // The only deduction is the revalidated and confirmed shortage for that amount.
            state[balances][id.to_string()] = json!(
                before
                    .checked_sub(reduction)
                    .ok_or("Invalid reward recovery reduction")?
            );
        }
    }
    let mut result = receive(state, run)?;
    result["recovery_reductions"] = plan;
    state["results"][key] = result.clone();
    Ok(result)
}

fn pending_reward(state: &Value) -> Result<Value, &'static str> {
    let pending = results(state)?
        .values()
        .filter(|r| {
            r["result_finalized"] == true
                && r["outcome"] != "defeat"
                && r["reward_receipt_acknowledged"] != true
        })
        .min_by_key(|r| integer(&r["quest_run_id"]).unwrap_or(MAX_SAFE));
    if let Some(result) = pending {
        validate_gold_breakdown(result.get("gold_breakdown"))?;
        return Ok(json!({"kind":"reward","result":result}));
    }
    Ok(Value::Null)
}
pub(crate) const UNSUPPORTED_CHECKPOINT_SCHEMA: &str =
    "Unsupported checkpoint schema; saved data was preserved";

fn checkpoint(text: &Value) -> Result<Value, &'static str> {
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
    let previous = checkpoint(previous_text)?;
    super::checkpoint::validate_scheduling(&previous)?;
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
    super::checkpoint::validate_drop_carryover(&previous, next)
}

pub fn apply(mut state: Value, operation: &str, a: &Value) -> Result<Value, String> {
    if !state.is_object() || state["initialized"] != true || !state["balances"].is_object() {
        return Err("保存データが不正です".into());
    }
    results(&state)?;
    let answer = match operation {
        "economyInventory" => economy_inventory(&state)?.clone(),
        "allocateGacha" => super::gacha_storage::allocate(&mut state)?,
        "gachaInventory" => {
            if pending(&state)? {
                return Err("先にQuestの報酬を確認してください".into());
            }
            economy_inventory(&state)?.clone()
        }
        "gachaPreflight" => super::gacha_storage::preflight(&state, a)?,
        "gachaClock" => super::gacha_storage::next_time(&state, &a[0])?,
        "gachaPlayerId" => json!(super::gacha_storage::player_id(&a[0])?),
        "gachaReceipt" => super::gacha_storage::receipt(&state, &a[0])?,
        "latestGachaReceipt" => super::gacha_storage::latest_receipt(&state)?,
        "commitGacha" => super::gacha_storage::commit(&mut state, &a[0])?,
        "allocateRun" => {
            if pending(&state)? {
                return Err("先にQuestの報酬を確認してください".into());
            }
            if let Some(failure) = reward_capacity_failure(&state, &a[0])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            let id = count(&state["next_run_id"])
                .filter(|v| *v < MAX_SAFE)
                .ok_or("QuestRunIDの上限です")?;
            state["next_run_id"] = json!(id + 1);
            json!(id)
        }
        "retryCheckpoint" => {
            let mut snapshot = checkpoint(&a[0])?;
            if snapshot["schema_version"] != json!(super::checkpoint::SCHEMA_VERSION) {
                return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
            }
            super::checkpoint::validate_scheduling(&snapshot)?;
            let run = count(&snapshot["quest_run_id"]).ok_or("Invalid saved Quest run")?;
            let next_run = count(&state["next_run_id"])
                .filter(|next| run < *next && *next < MAX_SAFE)
                .ok_or("Invalid Quest run counter")?;
            let defeated = &state["results"][run.to_string()];
            if snapshot["quest_run_id"] != a[1]["quest_run_id"]
                || snapshot["quest_id"] != a[1]["quest_id"]
                || snapshot["resume_wave_index"] != a[1]["wave_index"]
                || pending(&state)?
                || applied(&state, run)?
                || defeated["result_finalized"] != true
                || defeated["outcome"] != "defeat"
                || defeated["quest_id"] != a[1]["quest_id"]
                || defeated["wave_index"] != a[1]["wave_index"]
            {
                return Err("保存したWaveが再挑戦対象と一致しません。".into());
            }
            if let Some(failure) = reward_capacity_failure(&state, &a[2])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            state["next_run_id"] = json!(next_run + 1);
            snapshot["quest_run_id"] = json!(next_run);
            Value::String(snapshot.to_string())
        }
        "checkRewardCapacity" => {
            if let Some(failure) = reward_capacity_failure(&state, &a[0])? {
                return Ok(json!({"capacity_failure":failure}));
            }
            Value::Null
        }
        "results" => state.clone(),
        "finalize" => finalize(&mut state, a)?,
        "finalizeDefeat" => finalize_defeat(&mut state, &a[0])?,
        "receive" => receive(&mut state, &a[0])?,
        "rewardRecoveryPlan" => match recovery_plan(&state, &a[0]) {
            Ok(plan) => plan,
            Err(reason) => json!({"read_only":true,"reason":reason}),
        },
        "receiveRecovered" => receive_recovered(&mut state, &a[0], &a[1])?,
        "acknowledge" => {
            let key = count(&a[0])
                .ok_or("先に報酬を受け取ってください")?
                .to_string();
            if state["results"][&key]["reward_applied"] != true {
                return Err("先に報酬を受け取ってください".into());
            }
            state["results"][&key]["reward_receipt_acknowledged"] = json!(true);
            state["results"][&key].clone()
        }
        "pendingReward" => pending_reward(&state)?,
        "recovery" => {
            let snapshot = checkpoint(&a[0])?;
            let run = count(&snapshot["quest_run_id"])
                .ok_or("再開データが破損しています。保存データを保持しました。")?;
            let result = &state["results"][run.to_string()];
            if result.is_null() && applied(&state, run)? {
                return Err("Deleted completed Quest cannot resume".into());
            }
            if result["result_finalized"] == true {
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
                    if snapshot["schema_version"] != json!(super::checkpoint::SCHEMA_VERSION) {
                        return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
                    }
                    super::checkpoint::validate_scheduling(&snapshot)?;
                    json!({"kind":"defeat_confirmation","result":result,"checkpoint":a[0],"party":{
                        "schema_version":super::party::SCHEMA_VERSION,"revision":snapshot["party_revision"],
                        "formation_id":snapshot["party_snapshot"]["formation_id"],"members":snapshot["party_snapshot"]["members"]
                    }})
                } else {
                    json!({"kind":"completed","result":result})
                }
            } else {
                let version = snapshot["schema_version"]
                    .as_u64()
                    .ok_or("再開データが破損しています。保存データを保持しました。")?;
                if version != u64::from(super::checkpoint::SCHEMA_VERSION) {
                    return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
                }
                super::checkpoint::validate_scheduling(&snapshot)?;
                json!({"kind":"resume_confirmation","checkpoint":a[0]})
            }
        }
        "canSave" => {
            let snapshot = checkpoint(&a[0])?;
            if snapshot["schema_version"].as_u64()
                != Some(u64::from(super::checkpoint::SCHEMA_VERSION))
            {
                return Err(UNSUPPORTED_CHECKPOINT_SCHEMA.into());
            }
            super::checkpoint::validate_scheduling(&snapshot)?;
            let run = count(&snapshot["quest_run_id"])
                .filter(|r| *r < integer(&state["next_run_id"]).unwrap_or(0))
                .ok_or("未採番のQuestRunIDです")?;
            if pending(&state)?
                || applied(&state, run)?
                || state["results"][run.to_string()]["result_finalized"] == true
            {
                return Err("確定したQuest結果があるため戦闘データを更新できません".into());
            }
            check_checkpoint_successor(&a[0], &snapshot, &a[1])?;
            Value::Null
        }
        "canDelete" => {
            let key = count(&a[0]).ok_or("不正なQuestRunIDです")?.to_string();
            if a[1] == true && pending(&state)? {
                return Err("先にQuestの報酬を確認してください".into());
            }
            if a[1] != true && state["results"][key]["reward_applied"] != true {
                return Err("報酬の保存が完了していません".into());
            }
            Value::Null
        }
        "matchesCheckpoint" => {
            let snapshot = checkpoint(&a[0])?;
            if snapshot["quest_run_id"] != a[1]
                || (!a[2].is_null()
                    && (snapshot["quest_id"] != a[2]["quest_id"]
                        || snapshot["resume_wave_index"] != a[2]["wave_index"]))
            {
                return Err("別のQuestの保存データです".into());
            }
            Value::Null
        }
        _ => return Err("不正なQuest保存操作です".into()),
    };
    Ok(json!({"state":state,"answer":answer}))
}
