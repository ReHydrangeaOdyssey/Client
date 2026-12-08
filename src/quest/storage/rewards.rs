use super::{MAX_SAFE, applied, count, episode_points, integer, results};
use crate::quest::reward_totals::GOLD_ITEM_ID;
use serde_json::{Value, json};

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

pub(super) fn reward_capacity_failure(
    state: &Value,
    bounds: &Value,
) -> Result<Option<Value>, String> {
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

pub(super) fn finalize(state: &mut Value, a: &Value) -> Result<Value, &'static str> {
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
pub(super) fn receive(state: &mut Value, run: &Value) -> Result<Value, &'static str> {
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
pub(super) fn recovery_plan(state: &Value, run: &Value) -> Result<Value, &'static str> {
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

pub(super) fn receive_recovered(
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

pub(super) fn pending_reward(state: &Value) -> Result<Value, &'static str> {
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
