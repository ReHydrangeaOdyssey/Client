//! Explicit local deletion plans. Browser adapters perform only the confirmed file operations.
use serde_json::{Value, json};
use std::collections::BTreeSet;

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const CATEGORIES: [&str; 14] = [
    "currency:1",
    "currency:2",
    "currency:3",
    "currency:4",
    "currency:all",
    "ownership",
    "history",
    "episode",
    "party",
    "checkpoint",
    "assets",
    "settings",
    "cache",
    "queued_imports",
];
const SETTINGS: [&str; 5] = [
    "settings/config_cfg_override.yaml",
    "config.cnf",
    "settings/quest_start.json",
    "settings/character_display_selections.json",
    "settings/enemy_display_selections.json",
];
pub fn options() -> Value {
    json!([
        {"id":"currency:1","label":"聖王石","after":"残高を0にする"},
        {"id":"currency:2","label":"ゴールド","after":"残高を0にする"},
        {"id":"currency:3","label":"騎士ポイント","after":"残高を0にする"},
        {"id":"currency:4","label":"騎士メダル","after":"残高を0にする"},
        {"id":"currency:all","label":"全オフラインItem残高","after":"全Itemの残高を0にする"},
        {"id":"ownership","label":"ガチャ所持キャラクター","after":"全所持を消去する。再配布・返金は行わない"},
        {"id":"history","label":"確認済みQuest・報酬履歴","after":"明細を消去する。再付与防止情報は残す"},
        {"id":"episode","label":"Episode Pt","after":"累計を消去する"},
        {"id":"party","label":"Quest編成","after":"未編成にする"},
        {"id":"checkpoint","label":"Quest再開データ","after":"再開・再挑戦を放棄する"},
        {"id":"assets","label":"利用者取込素材","after":"選択した素材を削除する"},
        {"id":"settings","label":"Client設定","after":"利用者の設定上書きを削除し既定値へ戻す"},
        {"id":"cache","label":"通常キャッシュ","after":"保留素材・派生物・一時ファイルを削除する"},
        {"id":"queued_imports","label":"配置待ちの取り込み","after":"未配置の保存済み素材を破棄する。再取込には元データの選択が必要"}
    ])
}
pub fn initial_control() -> Value {
    json!({"generation":0,"next_operation_id":1,"pending":null})
}
pub fn guard(control: &Value, expected: &Value) -> Result<Value, &'static str> {
    let generation = counter(&control["generation"])?;
    counter(&control["next_operation_id"])?;
    if !control["pending"].is_null() {
        return Err("Local deletion recovery is required");
    }
    if !expected.is_null() && expected.as_u64() != Some(generation) {
        return Err("Local data was deleted; reload this editor");
    }
    Ok(json!(generation))
}
fn counter(v: &Value) -> Result<u64, &'static str> {
    v.as_u64()
        .filter(|v| *v < MAX_SAFE)
        .ok_or("Invalid deletion counter")
}
fn categories(v: &Value) -> Result<BTreeSet<String>, &'static str> {
    let mut selected = BTreeSet::new();
    for value in v.as_array().ok_or("Invalid deletion selection")? {
        let name = value
            .as_str()
            .filter(|s| CATEGORIES.contains(s) || currency_id(s).is_some())
            .ok_or("Invalid deletion category")?;
        if !selected.insert(name.to_owned()) {
            return Err("Duplicate deletion category");
        }
    }
    if selected.is_empty() {
        return Err("Select at least one deletion category");
    }
    Ok(selected)
}
fn currency_id(category: &str) -> Option<u32> {
    crate::serialization::json::canonical_u32(category.strip_prefix("currency:")?)
        .ok()
        .filter(|id| *id > 0)
}

fn selected_items(
    state: &Value,
    selected: &BTreeSet<String>,
    master_ids: &Value,
) -> Result<BTreeSet<u32>, &'static str> {
    if !selected.iter().any(|name| name.starts_with("currency:")) {
        return Ok(BTreeSet::new());
    }
    let mut known: BTreeSet<_> = (1..=4).collect();
    if let Some(ids) = master_ids.as_array() {
        for id in ids {
            known.insert(
                id.as_u64()
                    .and_then(|id| u32::try_from(id).ok())
                    .filter(|id| *id > 0)
                    .ok_or("Invalid Item Master ID")?,
            );
        }
    } else if !master_ids.is_null() {
        return Err("Invalid Item Master IDs");
    }
    for id in state["balances"]
        .as_object()
        .ok_or("Invalid Item balances")?
        .keys()
    {
        known.insert(
            crate::serialization::json::canonical_u32(id)
                .ok()
                .filter(|id| *id > 0)
                .ok_or("Invalid saved Item ID")?,
        );
    }
    let chosen: BTreeSet<_> = selected
        .iter()
        .filter_map(|name| currency_id(name))
        .collect();
    if !chosen.is_subset(&known) {
        return Err("Unknown Item selected");
    }
    Ok(if selected.contains("currency:all") {
        known
    } else {
        chosen
    })
}
fn user_asset(path: &str, allowed: &BTreeSet<String>) -> bool {
    path.starts_with("assets/")
        && allowed.contains(path)
        && ![
            "assets/scene/",
            "assets/data/",
            "assets/dict/",
            "assets/fallback_assets/",
            "assets/quest/",
            "assets/gacha/",
            "assets/formation/",
            "assets/master_data/",
            "assets/.scene_generated/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
}
fn category(path: &str, allowed: &BTreeSet<String>) -> Option<&'static str> {
    if path
        .strip_prefix("cache/temp/user_import/")
        .and_then(|relative| relative.split_once('/'))
        .is_some_and(|(id, _)| {
            id.parse::<u64>()
                .is_ok_and(|value| value > 0 && value.to_string() == id)
        })
    {
        let exact_payload = path
            .strip_prefix("cache/temp/user_import/")
            .and_then(|relative| relative.split_once('/'))
            .is_some_and(|(_, name)| name == "payload");
        return (exact_payload && allowed.contains(path)).then_some("queued_imports");
    }
    if path == "settings/quest_party.json" {
        Some("party")
    } else if path == ".cache/quest.json" {
        Some("checkpoint")
    } else if SETTINGS.contains(&path) {
        Some("settings")
    } else if path.starts_with("cache/") && !path.starts_with("cache/game_assets/") {
        Some("cache")
    } else if user_asset(path, allowed) {
        Some("assets")
    } else {
        None
    }
}
pub fn file_category(path: &str, allowed: &Value) -> Result<Value, &'static str> {
    if !crate::assets::browser_policy::local_path(path) || path.chars().any(char::is_control) {
        return Err("Unsafe deletion path");
    }
    let allowed = serde_json::from_value(allowed.clone()).map_err(|_| "Invalid asset allowlist")?;
    Ok(json!(category(path, &allowed)))
}
fn available(state: &Value) -> Result<(), &'static str> {
    if state.is_null() {
        return Ok(());
    }
    if state["initialized"] != true {
        return Err("Offline state is corrupt; deletion cannot initialize it");
    }
    let results = state["results"]
        .as_object()
        .ok_or("Invalid reward history")?;
    if results
        .values()
        .any(|v| v["reward_receipt_acknowledged"] != true)
    {
        return Err("Confirm pending Quest rewards before deletion");
    }
    Ok(())
}
pub fn prepare(
    state: &Value,
    control: &Value,
    selection: &Value,
    files: &Value,
    allowed: &Value,
) -> Result<Value, &'static str> {
    available(state)?;
    if !control["pending"].is_null() {
        return Err("Resume the pending deletion first");
    }
    let generation = counter(&control["generation"])?;
    let selected = categories(&selection["categories"])?;
    let allowed: BTreeSet<String> =
        serde_json::from_value(allowed.clone()).map_err(|_| "Invalid asset allowlist")?;
    let paths: BTreeSet<String> = serde_json::from_value(selection["assetPaths"].clone())
        .map_err(|_| "Invalid selected asset paths")?;
    if paths.iter().any(|p| {
        !matches!(category(p, &allowed), Some("assets" | "queued_imports"))
            || !category(p, &allowed).is_some_and(|kind| selected.contains(kind))
    }) {
        return Err("Unmanaged asset selected");
    }
    let mut confirmed = Vec::new();
    let mut seen = BTreeSet::new();
    for file in files.as_array().ok_or("Invalid file inventory")? {
        let path = file["path"].as_str().ok_or("Invalid file path")?;
        if !crate::assets::browser_policy::local_path(path)
            || path.chars().any(char::is_control)
            || !seen.insert(path)
        {
            return Err("Unsafe or duplicate deletion path");
        }
        if let Some(kind) = category(path, &allowed)
            && selected.contains(kind)
            && (!matches!(kind, "assets" | "queued_imports") || paths.contains(path))
        {
            if !crate::assets::browser_policy::hash(&file["sha256"])
                || file["size"].as_u64().is_none()
            {
                return Err("Invalid file fingerprint");
            }
            confirmed.push(
                json!({"path":path,"category":kind,"sha256":file["sha256"],"size":file["size"]}),
            );
        }
    }
    confirmed.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let economic = selected.iter().any(|s| {
        s.starts_with("currency:") || ["ownership", "history", "episode"].contains(&s.as_str())
    });
    if economic && state.is_null() {
        return Err("Offline economy is not initialized");
    }
    // Validate selected economic fields before showing a confirmation, without mutating the source.
    let mut preview = state.clone();
    let items = selected_items(state, &selected, &selection["masterItemIds"])?;
    if economic {
        apply_economy(&mut preview, &selected, &items)?;
    }
    let mut summary = summary(state, &selected, &confirmed);
    if !items.is_empty() {
        summary.retain(|entry| {
            !entry["category"]
                .as_str()
                .is_some_and(|name| name.starts_with("currency:"))
        });
        let targets: Vec<_> = items
            .iter()
            .map(|id| {
                let before = state["balances"][id.to_string()].as_u64().unwrap_or(0);
                json!({"item_id":id,"before":before})
            })
            .collect();
        summary.push(
            json!({"category":"currency","label":"オフラインItem残高","after":"残高を0にする",
            "count":items.len(),"targets":targets}),
        );
    }
    Ok(
        json!({"generation":generation,"selection":selection,"categories":selected,"files":confirmed,"summary":summary,"state":state}),
    )
}
fn summary(state: &Value, selected: &BTreeSet<String>, confirmed: &[Value]) -> Vec<Value> {
    options()
        .as_array()
        .unwrap()
        .iter()
        .filter(|o| selected.contains(o["id"].as_str().unwrap()))
        .map(|o| {
            let kind = o["id"].as_str().unwrap();
            let count = match kind {
                "ownership" => state["owned_characters"]
                    .as_array()
                    .map_or(0, |a| a.iter().filter(|v| !v.is_null()).count()),
                "history" => state["results"].as_object().map_or(0, |o| o.len()),
                "episode" => state["episode_pt_by_character_id"].as_object().map_or(0, |o| o.len()),
                s if s.starts_with("currency:") => 1,
                _ => confirmed.iter().filter(|f| f["category"] == kind).count(),
            };
            let targets = match kind {
                "ownership" => json!(state["owned_characters"].as_array().unwrap().iter().filter(|v| !v.is_null()).map(|v|json!({"instance":v["owned_instance_id"],"character":v["character_id"]})).collect::<Vec<_>>()),
                "history" => json!(state["results"].as_object().unwrap().keys().collect::<Vec<_>>()),
                "episode" => json!(state["episode_pt_by_character_id"].as_object().unwrap().keys().collect::<Vec<_>>()),
                s if s.starts_with("currency:") => json!([s.strip_prefix("currency:").unwrap()]),
                _ => json!([]),
            };
            json!({"category":kind,"label":o["label"],"after":o["after"],"count":count,"targets":targets})
        })
        .collect()
}
fn bump(state: &mut Value, key: &str) -> Result<(), &'static str> {
    // Each committed change advances its revision once; retries use the persisted journal instead.
    state[key] = json!(counter(&state[key])? + 1);
    Ok(())
}
fn applied(state: &Value) -> Result<BTreeSet<u64>, &'static str> {
    let values = state["applied_runs"]
        .as_array()
        .ok_or("Invalid applied Run ledger")?;
    values
        .iter()
        .map(|v| {
            v.as_u64()
                .filter(|v| *v > 0 && *v <= MAX_SAFE)
                .ok_or("Invalid applied Run ID")
        })
        .collect()
}
fn apply_economy(
    state: &mut Value,
    selected: &BTreeSet<String>,
    items: &BTreeSet<u32>,
) -> Result<(), &'static str> {
    let mut balance_changed = false;
    for &id in items {
        let key = id.to_string();
        let value = match state["balances"].get(&key) {
            Some(value) => value
                .as_u64()
                .filter(|value| *value <= MAX_SAFE)
                .ok_or("Invalid selected balance")?,
            None if id > 4 => 0,
            None => return Err("Invalid selected balance"),
        };
        balance_changed |= value != 0;
        if id <= 4 || value != 0 {
            state["balances"][key] = json!(0);
        }
    }
    if selected.contains("episode") {
        let points = state["episode_pt_by_character_id"]
            .as_object()
            .ok_or("Invalid Episode Pt")?;
        if points.iter().any(|(id, v)| {
            crate::serialization::json::canonical_u32(id).is_err()
                || v.as_u64().is_none_or(|v| v > MAX_SAFE)
        }) {
            return Err("Invalid Episode Pt entry");
        }
        balance_changed |= !points.is_empty();
        state["episode_pt_by_character_id"] = json!({});
    }
    if balance_changed {
        bump(state, "offline_balance_revision")?;
    }
    if selected.contains("ownership") {
        let owned = state["owned_characters"]
            .as_array()
            .filter(|a| a.len() == 1000)
            .ok_or("Invalid ownership snapshot")?;
        let mut ids = BTreeSet::new();
        for item in owned.iter().filter(|v| !v.is_null()) {
            let id = item["owned_instance_id"]
                .as_u64()
                .filter(|v| *v > 0 && *v <= MAX_SAFE)
                .ok_or("Invalid owned instance")?;
            if item["character_id"]
                .as_u64()
                .is_none_or(|v| v >= u64::from(u32::MAX))
                || !ids.insert(id)
            {
                return Err("Invalid owned character");
            }
        }
        if !ids.is_empty() {
            state["owned_characters"] = json!(vec![Value::Null; 1000]);
            bump(state, "inventory_revision")?;
        }
    }
    if selected.contains("history") {
        let mut ids = applied(state)?;
        for result in state["results"]
            .as_object()
            .ok_or("Invalid reward history")?
            .values()
        {
            if result["reward_applied"] != true || result["reward_receipt_acknowledged"] != true {
                return Err("Unconfirmed reward history");
            }
            ids.insert(
                result["quest_run_id"]
                    .as_u64()
                    .filter(|id| *id > 0 && *id <= MAX_SAFE)
                    .ok_or("Invalid result Run ID")?,
            );
        }
        state["applied_runs"] = json!(ids);
        state["results"] = json!({});
    }
    Ok(())
}
pub fn commit(
    mut state: Value,
    mut control: Value,
    confirmed: &Value,
    current: &Value,
) -> Result<Value, &'static str> {
    if confirmed != current
        || confirmed["state"] != state
        || confirmed["generation"] != control["generation"]
    {
        return Err("Data changed; confirm the deletion again");
    }
    available(&state)?;
    if !control["pending"].is_null() {
        return Err("Deletion already in progress");
    }
    let selected = categories(&confirmed["categories"])?;
    if !state.is_null() {
        let items = selected_items(&state, &selected, &confirmed["selection"]["masterItemIds"])?;
        apply_economy(&mut state, &selected, &items)?;
    }
    let id = counter(&control["next_operation_id"])?;
    if id == 0 {
        return Err("Invalid deletion operation ID");
    }
    control["generation"] = json!(counter(&control["generation"])? + 1);
    control["next_operation_id"] = json!(id + 1);
    control["pending"] = json!({"id":id,"categories":selected,"files":confirmed["files"],"completed":[],"inventory_synced":!selected.contains("ownership")});
    Ok(json!({"state":state,"control":control}))
}
pub fn resume(control: &Value, allowed: &Value) -> Result<Value, &'static str> {
    let generation = counter(&control["generation"])?;
    let next = counter(&control["next_operation_id"])?;
    let journal = &control["pending"];
    let id = counter(&journal["id"])?;
    if id == 0 || id >= next || generation == 0 {
        return Err("Invalid deletion journal ID");
    }
    let selected = categories(&journal["categories"])?;
    let mut paths = BTreeSet::new();
    for item in journal["files"]
        .as_array()
        .ok_or("Invalid deletion journal files")?
    {
        let path = item["path"].as_str().ok_or("Invalid deletion path")?;
        let kind = file_category(path, allowed)?;
        if kind.is_null()
            || kind != item["category"]
            || !selected.contains(kind.as_str().ok_or("Invalid category")?)
            || !paths.insert(path)
            || !crate::assets::browser_policy::hash(&item["sha256"])
            || item["size"].as_u64().is_none()
        {
            return Err("Invalid confirmed deletion file");
        }
    }
    let mut completed = BTreeSet::new();
    for item in journal["completed"]
        .as_array()
        .ok_or("Invalid deletion progress")?
    {
        let path = item.as_str().ok_or("Invalid completed path")?;
        if !paths.contains(path) || !completed.insert(path) {
            return Err("Invalid deletion progress");
        }
    }
    let synced = journal["inventory_synced"]
        .as_bool()
        .ok_or("Invalid inventory sync state")?;
    if !synced && !selected.contains("ownership") {
        return Err("Unconfirmed inventory sync");
    }
    Ok(journal.clone())
}
pub fn progress(mut control: Value, path: &str) -> Result<Value, &'static str> {
    let journal = &mut control["pending"];
    if !journal.is_object() {
        return Err("Missing deletion journal");
    }
    if path == "settings/gacha/owned_characters.json" {
        if !journal["categories"]
            .as_array()
            .is_some_and(|a| a.contains(&json!("ownership")))
        {
            return Err("Unconfirmed inventory sync");
        }
        journal["inventory_synced"] = json!(true);
    } else {
        if !journal["files"]
            .as_array()
            .is_some_and(|a| a.iter().any(|f| f["path"] == path))
        {
            return Err("Unconfirmed deletion path");
        }
        let done = journal["completed"]
            .as_array_mut()
            .ok_or("Invalid deletion journal")?;
        if !done.contains(&json!(path)) {
            done.push(json!(path));
        }
    }
    Ok(control)
}
pub fn finish(mut control: Value) -> Result<Value, &'static str> {
    let pending = &control["pending"];
    let done = pending["completed"]
        .as_array()
        .ok_or("Invalid deletion journal")?;
    if pending["inventory_synced"] != true
        || pending["files"]
            .as_array()
            .ok_or("Invalid deletion files")?
            .iter()
            .any(|f| !done.contains(&f["path"]))
    {
        return Err("Deletion has unfinished categories");
    }
    control["pending"] = Value::Null;
    Ok(control)
}
