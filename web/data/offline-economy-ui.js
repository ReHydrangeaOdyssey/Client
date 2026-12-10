import {boundary, fail, ok} from "../shared/io.js";
import {storageError, userError} from "../shared/user-error.js";
import {prepareOfflineEconomy, readOfflineDrawHistory, readOfflineDrawReceipt} from "./offline-economy.js";

function explainChangedDrawQuote(result) {
  return result.code === "GACHA_QUOTE_CHANGED"
    ? {...result, userMessage:"抽選条件が変わりました。抽選を選び直して、最新の条件を確認してください。"}
    : result;
}

function inventorySyncError(failure, message) {
  const storageFailure = failure.exception?.name === "QuotaExceededError"
    ? {...failure, kind:"storage_full"} : failure;
  return storageError(storageFailure, "GACHA_INVENTORY_SYNC_FAILED", message, failure.error, {
    component:"gacha", operation:"sync_inventory", exception:failure.exception,
    occurrence:failure.exception ?? failure,
    detail:{path:"./settings/gacha/owned_characters.json", diagnostic:failure.reason ?? failure.code},
  });
}

function receiptReadError(failure, message) {
  return storageError(failure, "GACHA_RECEIPT_READ_FAILED", message, failure.error, {
    component:"gacha", operation:"read_receipt", exception:failure.exception,
    occurrence:failure.exception ?? failure,
    detail:{diagnostic:failure.reason ?? failure.code},
  });
}

function showOfflineDraw(panel, economy, renderCharacters, allowOpen) {
  const receipt = economy.ok ? economy.value.latestDraw : null;
  const syncFailure = economy.ok && !economy.value.inventory.ok ? economy.value.inventory : null;
  const lookupFailure = economy.ok ? economy.value.lookupFailure : null;
  const status = panel.querySelector("#offline-draw-status");
  const awardsList = panel.querySelector("#offline-draw-awards");
  const retry = panel.querySelector("#offline-inventory-retry");
  const history = panel.querySelector("#offline-draw-history");
  const lookup = panel.querySelector("#offline-draw-lookup");
  const missing = lookupFailure?.kind === "receipt_missing";
  const ids = economy.ok ? economy.value.receiptIds ?? [] : [];
  history.replaceChildren(...ids.map(id => {
    const option = document.createElement("option");
    option.value = String(id);
    option.textContent = String(id);
    return option;
  }));
  const selectedId = receipt?.gacha_operation_id ?? economy.value?.lookupId;
  if (ids.includes(selectedId)) history.value = String(selectedId);
  history.disabled = lookup.disabled = !ids.length;
  lookup.textContent = "結果を照会";
  retry.hidden = !syncFailure && (!lookupFailure || missing);
  retry.textContent = syncFailure ? "所持データの同期を再試行" : "結果の照会を再試行";
  if (lookupFailure) {
    status.textContent = missing ? lookupFailure.error
      : receiptReadError(lookupFailure, "確定済みのガチャ結果を読み込めませんでした。");
    renderCharacters(awardsList, []);
    if (allowOpen) panel.open = true;
    return;
  }
  if (syncFailure) {
    status.textContent = inventorySyncError(syncFailure, "ガチャの結果を所持データに反映できませんでした。");
    renderCharacters(awardsList, []);
    if (allowOpen) panel.open = true;
    return;
  }
  if (!receipt) {
    renderCharacters(awardsList, []);
    status.textContent = economy.ok ? "確定済みの結果はありません。"
      : receiptReadError(economy, "結果を読み込めませんでした。");
    return;
  }
  const recovered = economy.value.recoveredDraw !== null;
  status.textContent = recovered
    ? `操作 ${receipt.gacha_operation_id} の確定結果を復元しました。`
    : `操作 ${receipt.gacha_operation_id}`;
  renderCharacters(awardsList, receipt.awarded);
  if (recovered && allowOpen) panel.open = true;
}

function characterLists(gameAssets, showError, current) {
  let session;
  const requests = new WeakMap();
  function isCurrent(active) {
    const source = gameAssets();
    return current() && session === active && source === active.source &&
      source.questCatalogRevision === active.revision && source.hasVerifiedCharacterMaster === active.hasMaster;
  }
  function reset() {
    if (session?.imageUrl) URL.revokeObjectURL(session.imageUrl);
    session = null;
  }
  function display(list, records, labels = null, imageUrl = null) {
    list.replaceChildren(...records.map(({character_id, owned_instance_id}) => {
      const item = document.createElement("li");
      if (imageUrl) {
        const image = document.createElement("img");
        image.src = imageUrl;
        image.alt = "";
        image.width = image.height = 40;
        image.loading = "lazy";
        item.append(image);
      }
      const label = labels?.get(character_id);
      item.append(`${label ?? `Character ID ${character_id}`}${labels && !label ? "（Master未収録）" : ""}・所持個体 ${owned_instance_id}`);
      return item;
    }));
  }
  async function presentation(active) {
    const [names, image] = await Promise.all([
      active.hasMaster ? boundary(() => active.source.characterChoices()) : ok(null),
      boundary(() => active.source.readCharacterFallbackImage()),
    ]);
    const result = image.ok ? image.value : image;
    const bitmap = result.ok ? result.value : null;
    let imageUrl = null;
    try {
      if (!isCurrent(active)) return null;
      if (!names.ok) showError(names.error, "キャラクター名を読み込めませんでした。", "CHARACTER_NAME_READ_FAILED");
      if (!result.ok) showError(result.error, "キャラクター画像を読み込めませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      if (bitmap) {
        const thumbnail = await boundary(async () => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 40;
          // Fit the longest image edge to the square thumbnail without changing its aspect ratio.
          const scale = canvas.width / Math.max(bitmap.width, bitmap.height);
          const width = bitmap.width * scale;
          const height = bitmap.height * scale;
          canvas.getContext("2d").drawImage(bitmap, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
          const blob = await new Promise(resolve => canvas.toBlob(resolve));
          if (!blob) throw new Error("キャラクター画像を生成できませんでした。");
          return isCurrent(active) ? URL.createObjectURL(blob) : null;
        });
        if (thumbnail.ok) {
          if (isCurrent(active)) active.imageUrl = imageUrl = thumbnail.value;
          else if (thumbnail.value) URL.revokeObjectURL(thumbnail.value);
        }
        else if (isCurrent(active)) showError(thumbnail.error, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      }
      return {labels:names.ok && names.value ? new Map(names.value.map(entry => [entry.character_id, entry.label])) : null, imageUrl};
    } finally { bitmap?.close(); }
  }
  return {
    clear(list) { requests.delete(list); list.replaceChildren(); },
    render(list, records) {
      const request = Symbol();
      requests.set(list, request);
      display(list, records);
      if (!records.length) return;
      const source = gameAssets();
      const revision = source.questCatalogRevision;
      const hasMaster = source.hasVerifiedCharacterMaster;
      if (session && (session.source !== source || session.revision !== revision || session.hasMaster !== hasMaster)) reset();
      const active = session ??= {source, revision, hasMaster};
      active.ready ??= presentation(active);
      void active.ready.then(result => {
        if (result && isCurrent(active) && requests.get(list) === request)
          display(list, records, result.labels, result.imageUrl);
      }).catch(error => {
        if (isCurrent(active)) showError(error.message, "キャラクター画像を表示できませんでした。", "CHARACTER_FALLBACK_LOAD_FAILED");
      });
    },
    reset,
  };
}

export function installOfflineEconomyUI(runtime, {current, showError, repairGameData,
  readDrawReceipt = readOfflineDrawReceipt, readDrawHistory = readOfflineDrawHistory}) {
  const controls = document.querySelector("#offline-gacha-controls");
  const balanceStatus = controls.querySelector("[data-gacha-balances]");
  const drawProgress = controls.querySelector("[data-gacha-draw-progress]");
  const fixedOptions = controls.querySelector("[data-gacha-fixed-options]");
  const bindingStatus = controls.querySelector("[data-gacha-binding-status]");
  const repair = controls.querySelector("[data-gacha-data-repair]");
  const repairStatus = controls.querySelector("[data-gacha-data-status]");
  const drawResult = document.querySelector("#offline-draw-result");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  const history = drawResult.querySelector("#offline-draw-history");
  const lookup = drawResult.querySelector("#offline-draw-lookup");
  const inventory = document.querySelector("#offline-gacha-inventory");
  const owned = inventory.querySelector("ol");
  const inventoryStatus = inventory.querySelector("[role=status]");
  const inventoryReadRetry = inventory.querySelector("#offline-unit-inventory-retry");
  const enhancementStatus = document.querySelector("#offline-unit-enhancement-status");
  const characters = characterLists(() => runtime.gameAssets, showError, current);
  const renderReceipt = (list, records) => characters.render(list, records);
  drawResult.hidden = true;
  drawResult.open = false;
  inventoryRetry.disabled = false;
  let scene = null;
  let sceneVisit = 0;
  let drawing = false;
  let repairing = false;
  let repairMode = null;
  let economyRefresh = null;
  let pendingDrawReceipt = null;
  let readingDrawReceipt = null;
  let displayedDrawResult = false;
  const operationInProgress = () => drawing || repairing || economyRefresh !== null;
  const needsInventoryRecovery = economy => economy?.ok && economy.value?.inventory?.ok === false;
  const browsing = () => drawResult.open;
  const renderMode = () => { controls.hidden = scene !== "gacha" || browsing(); };
  function showDrawProgress(message) {
    drawProgress.hidden = !message;
    drawProgress.textContent = message;
  }
  function renderControls(economy) {
    const snapshot = economy.ok ? economy.value : null;
    const ownedSlots = snapshot?.owned?.filter(record => record !== null).length;
    const free = ownedSlots === undefined ? null : snapshot.owned.length - ownedSlots;
    balanceStatus.textContent = snapshot?.balances && free !== null
      ? `聖王石 ${snapshot.balances["1"]}・騎士ポイント ${snapshot.balances["3"]}・所持 ${ownedSlots} / ${snapshot.owned.length}・空き ${free}`
      : "残高・所持データを確認できません。";
    const busy = operationInProgress();
    const issues = new Set();
    const summaries = [];
    const actions = ["GACHA_RARE_1", "GACHA_RARE_10", "GACHA_NORMAL_1", "GACHA_NORMAL_10"];
    const bound = new Set(actions.filter(code => runtime.hasSceneAction?.("gacha", code)));
    for (const code of actions) {
      const input = runtime.gameAssets?.gachaButtonDraw(code);
      if (!input?.ok) continue;
      const {kind, id, draws, item_id, cost} = input.value;
      const ready = runtime.gameAssets.gachaReady(kind, id);
      if (!ready.ok) issues.add(ready.kind);
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      const reason = needsInventoryRecovery(economy) ? "所持データの同期が必要"
        : !ready.ok ? ready.error ?? "抽選データを利用できません"
        : free === null || !snapshot?.balances ? "所持・残高未確認"
        : snapshot.balances[item_id] < cost ? "残高不足" : free < draws ? "空き枠不足" : "";
      const description = `${currency}で${draws}連（${cost}）${reason ? "・" + reason : ""}`;
      if (bound.has(code)) {
        const summary = document.createElement("li");
        summary.textContent = description;
        summaries.push(summary);
      }
    }
    fixedOptions.replaceChildren(...summaries);
    fixedOptions.hidden = summaries.length === 0;
    bindingStatus.hidden = bound.size === actions.length;
    bindingStatus.textContent = bound.size === 0 ? "この配布では抽選ボタンを利用できません。"
      : bound.size < actions.length ? "この配布では一部の抽選ボタンを利用できません。" : "";
    repairMode = ["missing", "corrupt", "unavailable"].some(kind => issues.has(kind)) ? "download"
      : issues.has("invalid_published_data") ? "revision" : null;
    repair.hidden = !repairMode;
    repair.disabled = busy;
    repair.textContent = repairMode === "revision" ? "抽選データの修正版を確認" : "抽選データを再取得";
  }
  function renderEconomy(economy, openReceipt = false, keepReceiptClosed = false) {
    renderControls(economy);
    const wasOpen = drawResult.open;
    showOfflineDraw(drawResult, economy, renderReceipt, !keepReceiptClosed);
    if (openReceipt && !keepReceiptClosed) drawResult.open = true;
    if (!wasOpen && drawResult.open) displayedDrawResult = true;
    renderMode();
  }
  function renderInventory(economy) {
    const snapshot = economy.ok ? economy.value.owned : null;
    const records = snapshot?.filter(record => record !== null) ?? [];
    inventoryReadRetry.hidden = Boolean(snapshot);
    inventoryStatus.textContent = snapshot
      ? records.length ? `所持 ${records.length} / ${snapshot.length}` : "所持キャラクターはいません。"
      : economy.ok && !economy.value.inventory.ok
        ? inventorySyncError(economy.value.inventory, "所持データを同期できませんでした。同期を再試行してください。")
        : "確定済みの所持データを確認できません。";
    characters.render(owned, records);
  }
  const refreshOfflineEconomy = (operationId = null, viewOnly = false) => {
    const visit = sceneVisit;
    const source = runtime.gameAssets;
    const valid = () => current() && sceneVisit === visit && runtime.gameAssets === source;
    if (operationId === null && pendingDrawReceipt === null && !economyRefresh && scene === "gacha" && drawResult.open)
      operationId = runtime.offlineEconomy?.value?.latestDraw?.gacha_operation_id ?? null;
    if (operationId !== null) {
      if (economyRefresh && readingDrawReceipt === operationId && pendingDrawReceipt === operationId)
        return economyRefresh;
      pendingDrawReceipt = operationId;
      if (economyRefresh) return economyRefresh.then(() => !valid() || pendingDrawReceipt === null
        ? undefined : refreshOfflineEconomy(null, viewOnly));
    }
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    if (scene === "unit_list") {
      inventoryReadRetry.disabled = true;
      inventoryStatus.textContent = "確定済みの所持データを確認しています。";
    }
    lookup.disabled = true;
    repair.disabled = true;
    const receiptId = readingDrawReceipt = pendingDrawReceipt;
    const resultWasOpen = drawResult.open;
    economyRefresh = (async () => {
      const initializeEconomy = source.hasPublishedCandidate ? () => source.initialEconomyState() : null;
      const economy = receiptId === null ? await boundary(viewOnly ? readDrawHistory : () => prepareOfflineEconomy(initializeEconomy))
        : await (async () => {
          const attempt = await boundary(() => readDrawReceipt(receiptId, {includeSnapshot:true}));
          if (!valid() || pendingDrawReceipt !== receiptId) return null;
          const receipt = attempt.ok ? attempt.value : attempt;
          if (receipt.ok || receipt.kind === "receipt_missing")
            pendingDrawReceipt = null;
          if (receipt.ok) {
            const {receipt: selected, repaired, ...snapshot} = receipt.value;
            return ok({...snapshot, latestDraw:selected, recoveredDraw:repaired ? selected : null, inventory:ok(null)});
          }
          if (receipt.kind === "receipt_missing") {
            return ok({...receipt.snapshot, latestDraw:null, recoveredDraw:null,
              inventory:receipt.snapshot?.inventory ?? ok(null), lookupFailure:receipt, lookupId:receiptId});
          }
          return ok({receiptIds:runtime.offlineEconomy?.value?.receiptIds ?? [],
            balances:null, owned:null,
            latestDraw:null, recoveredDraw:null,
            inventory:receipt.kind === "recovery_required" ? receipt : ok(null),
            lookupFailure:receipt.kind !== "recovery_required" ? receipt : null, lookupId:receiptId});
        })();
      if (!valid() || economy === null || (receiptId === null && pendingDrawReceipt !== null)) return;
      if (economy.ok && economy.value === null) {
        runtime.offlineEconomy = ok({latestDraw:null, recoveredDraw:null, inventory:ok(null), receiptIds:[]});
        if (scene === "gacha") renderEconomy(runtime.offlineEconomy);
        if (scene === "unit_list") renderInventory(runtime.offlineEconomy);
        return;
      }
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      if (scene === "gacha") renderEconomy(economy, receiptId !== null, resultWasOpen && !drawResult.open);
      if (scene === "unit_list") renderInventory(economy);
    })().finally(() => {
      economyRefresh = null;
      readingDrawReceipt = null;
      if (current()) inventoryRetry.disabled = false;
      if (valid() && scene === "unit_list") inventoryReadRetry.disabled = false;
      if (scene === "gacha" && current() && runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
    });
    return economyRefresh;
  };
  lookup.onclick = () => {
    if (scene !== "gacha" || !current() || lookup.disabled || operationInProgress()) return;
    const id = Number(history.value);
    if (Number.isSafeInteger(id) && id > 0) return refreshOfflineEconomy(id);
  };
  drawResult.ontoggle = () => {
    const displayed = displayedDrawResult;
    displayedDrawResult = false;
    if (!displayed && drawResult.open && (drawing || repairing)) drawResult.open = false;
    renderMode();
    if (displayed) return;
    if (scene === "gacha" && current() && drawResult.open && !economyRefresh)
      return refreshOfflineEconomy(null, true);
  };
  inventoryReadRetry.onclick = () => {
    if (scene === "unit_list" && current()) return refreshOfflineEconomy(null, true);
  };
  inventoryRetry.onclick = async () => {
    if (scene !== "gacha" || !current()) return;
    const refreshed = await boundary(() => refreshOfflineEconomy(null, true));
    if (!refreshed.ok && current()) {
      showError(refreshed.error, "所持データの確認を完了できませんでした。", "INVENTORY_REFRESH_FAILED");
    }
  };
  const ui = {
    refreshOfflineEconomy,
    canLeave() {
      return (scene === "gacha" || scene === "unit_list") && operationInProgress()
        ? fail("所持データまたはガチャの処理が終わるまでお待ちください。") : ok(null);
    },
    async drawFromScene(code) {
      const active = runtime.active;
      const assets = runtime.gameAssets;
      const stillDisplayed = () => current() && active?.scene === "gacha" && runtime.active === active && runtime.gameAssets === assets;
      if (!stillDisplayed() || operationInProgress() || browsing()) return fail("ガチャを実行できません。");
      if (needsInventoryRecovery(runtime.offlineEconomy)) {
        renderEconomy(runtime.offlineEconomy, true);
        const message = "所持データの同期を再試行してから抽選してください。";
        return {...fail(message), code:"GACHA_INVENTORY_SYNC_REQUIRED", userMessage:message};
      }
      const drawRequest = assets.gachaButtonDraw(code);
      if (!drawRequest.ok) return drawRequest;
      const {kind, id, draws} = drawRequest.value;
      drawing = true;
      showDrawProgress("抽選条件を確認しています。");
      if (runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
      try {
        const quoted = await assets.quoteDraw(kind, id, draws);
        if (!stillDisplayed()) return fail("画面が変更されました。");
        if (!quoted.ok) return explainChangedDrawQuote(quoted);
        const {cost, balance, free_slots} = quoted.value.capacity;
        const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
        if (!window.confirm(`${draws}連ガチャ\n消費：${currency} ${cost}\n現在の残高：${balance}\n所持枠の空き：${free_slots}`)) return ok(null);
        if (!stillDisplayed()) return fail("画面が変更されました。");
        showDrawProgress("抽選結果を保存しています。");
        const result = await assets.saveDraw(kind, id, draws, quoted.value, stillDisplayed);
        if (!stillDisplayed()) return result;
        const operationId = result.ok ? result.value.gacha_operation_id
          : result.kind === "recovery_required" ? result.operationId ?? null : null;
        showDrawProgress("確定結果と所持データを確認しています。");
        await refreshOfflineEconomy(operationId, true);
        return explainChangedDrawQuote(result);
      } finally {
        drawing = false;
        if (stillDisplayed()) {
          showDrawProgress("");
          if (runtime.offlineEconomy) renderControls(runtime.offlineEconomy);
        }
      }
    },
    setScene(name) {
      const visit = ++sceneVisit;
      pendingDrawReceipt = null;
      scene = name;
      repairStatus.textContent = "";
      showDrawProgress("");
      drawResult.hidden = scene !== "gacha";
      drawResult.open = false;
      displayedDrawResult = false;
      inventory.hidden = scene !== "unit_list";
      enhancementStatus.hidden = scene !== "unit_enhancement";
      inventoryReadRetry.hidden = true;
      renderMode();
      characters.clear(owned);
      characters.reset();
      if (scene === "gacha") {
        renderEconomy(ok({inventory:ok(null), latestDraw:null}));
        drawResult.querySelector("#offline-draw-status").textContent = "確定済みの結果を確認しています。";
      }
      if (scene === "unit_list") {
        inventoryStatus.textContent = "確定済みの所持データを確認しています。";
      }
      if (scene === "gacha" || scene === "unit_list") {
        queueMicrotask(async () => {
          if (economyRefresh) await economyRefresh;
          if (sceneVisit === visit && current() && runtime.active?.scene === name)
            await refreshOfflineEconomy(null, true);
        });
      }
    },
    dispose() {
      sceneVisit++;
      pendingDrawReceipt = null;
      scene = null;
      inventoryRetry.onclick = lookup.onclick = drawResult.ontoggle = inventoryReadRetry.onclick = null;
      repair.onclick = null;
      characters.reset();
    },
  };
  repair.onclick = async () => {
    if (scene !== "gacha" || !current() || repair.disabled || !repairMode) return;
    const active = runtime.active;
    const download = repairMode === "download";
    repairing = true;
    repairStatus.textContent = download ? "抽選データを確認・取得しています。" : "公開中の修正版を確認しています。";
    renderControls(runtime.offlineEconomy ?? ok(null));
    try {
      const attempt = await boundary(() => repairGameData(download));
      const result = attempt.ok ? attempt.value : attempt;
      if (!current() || runtime.active !== active) return;
      renderControls(runtime.offlineEconomy ?? ok(null));
      repairStatus.textContent = result.userMessage ?? (result.ok ?
        repairMode ? "現在の配布では利用できない抽選があります。" : "抽選データを確認しました。"
        : result.error);
    } finally {
      repairing = false;
      if (current() && runtime.active === active) renderControls(runtime.offlineEconomy ?? ok(null));
    }
  };
  return ui;
}
