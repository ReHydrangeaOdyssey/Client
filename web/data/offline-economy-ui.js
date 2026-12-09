import {boundary, fail, ok} from "../shared/io.js";
import {userError} from "../shared/user-error.js";
import {prepareOfflineEconomy, readOfflineDrawReceipt} from "./offline-economy.js";

export function showOfflineDraw(panel, economy) {
  const receipt = economy.ok ? economy.value.latestDraw : null;
  const syncFailure = economy.ok && !economy.value.inventory.ok ? economy.value.inventory : null;
  const lookupFailure = economy.ok ? economy.value.lookupFailure : null;
  const status = panel.querySelector("#offline-draw-status");
  const awardsList = panel.querySelector("#offline-draw-awards");
  const retry = panel.querySelector("#offline-inventory-retry");
  const missing = lookupFailure?.kind === "receipt_missing";
  retry.hidden = !syncFailure && (!lookupFailure || missing);
  retry.textContent = syncFailure ? "所持データの同期を再試行" : "結果の照会を再試行";
  panel.hidden = !receipt && !syncFailure && !lookupFailure;
  if (lookupFailure) {
    status.textContent = missing ? lookupFailure.error : userError("GACHA_RECEIPT_READ_FAILED",
      "確定済みのガチャ結果を読み込めませんでした。", lookupFailure.error);
    awardsList.replaceChildren();
    panel.open = true;
    return;
  }
  if (syncFailure) {
    status.textContent = userError("GACHA_INVENTORY_SYNC_FAILED",
      "ガチャの結果を所持データに反映できませんでした。", syncFailure.error);
    awardsList.replaceChildren();
    panel.open = true;
    return;
  }
  if (!receipt) return;
  const recovered = economy.value.recoveredDraw !== null;
  status.textContent = recovered
    ? `操作 ${receipt.gacha_operation_id} の確定結果を復元しました。`
    : `操作 ${receipt.gacha_operation_id}`;
  const awards = receipt.awarded.map(({character_id, owned_instance_id}) => {
    const item = document.createElement("li");
    item.textContent = `Character ID ${character_id}（所持個体 ${owned_instance_id}）`;
    return item;
  });
  awardsList.replaceChildren(...awards);
  if (recovered) panel.open = true;
}

export function installOfflineEconomyUI(runtime, {current, showError}) {
  const drawResult = document.querySelector("#offline-draw-result");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  drawResult.hidden = true;
  drawResult.open = false;
  inventoryRetry.disabled = false;
  let scene = null;
  let drawing = false;
  let economyRefresh = null;
  let pendingDrawReceipt = null;
  const refreshOfflineEconomy = (operationId = null) => {
    if (operationId !== null) {
      pendingDrawReceipt = operationId;
      if (economyRefresh) return economyRefresh.then(() => refreshOfflineEconomy());
    }
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    economyRefresh = (async () => {
      const initializeEconomy = runtime.gameAssets.hasPublishedCandidate
        ? () => runtime.gameAssets.initialEconomyState() : null;
      const receiptId = pendingDrawReceipt;
      const economy = receiptId === null ? await boundary(() => prepareOfflineEconomy(initializeEconomy))
        : await (async () => {
          const attempt = await boundary(() => readOfflineDrawReceipt(receiptId));
          const receipt = attempt.ok ? attempt.value : attempt;
          if ((receipt.ok || receipt.kind === "receipt_missing") && pendingDrawReceipt === receiptId)
            pendingDrawReceipt = null;
          return ok({latestDraw:receipt.ok ? receipt.value : null,
            recoveredDraw:receipt.ok ? receipt.value : null,
            inventory:receipt.kind === "recovery_required" ? receipt : ok(null),
            lookupFailure:!receipt.ok && receipt.kind !== "recovery_required" ? receipt : null});
        })();
      if (economy.ok && economy.value === null) return;
      if (!current()) return;
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      if (scene === "gacha") showOfflineDraw(drawResult, economy);
    })().finally(() => {
      economyRefresh = null;
      if (current()) inventoryRetry.disabled = false;
    });
    return economyRefresh;
  };
  inventoryRetry.onclick = async () => {
    if (scene !== "gacha" || !current()) return;
    const refreshed = await boundary(() => refreshOfflineEconomy());
    if (!refreshed.ok && current()) {
      showError(refreshed.error, "所持データの確認を完了できませんでした。", "INVENTORY_REFRESH_FAILED");
    }
  };
  return {
    refreshOfflineEconomy,
    async drawFromScene(code) {
      const active = runtime.active;
      const stillDisplayed = () => current() && active?.scene === "gacha" && runtime.active === active;
      if (!stillDisplayed() || drawing) return fail("ガチャを実行できません。");
      const drawRequest = runtime.gameAssets.gachaButtonDraw(code);
      if (!drawRequest.ok) return drawRequest;
      const {kind, id, draws} = drawRequest.value;
      drawing = true;
      try {
        const quoted = await runtime.gameAssets.quoteDraw(kind, id, draws);
        if (!stillDisplayed()) return fail("画面が変更されました。");
        if (!quoted.ok) return quoted;
        const {cost, balance, free_slots} = quoted.value.capacity;
        const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
        if (!window.confirm(`${draws}連ガチャ\n消費：${currency} ${cost}\n現在の残高：${balance}\n所持枠の空き：${free_slots}`)) return ok(null);
        const result = await runtime.gameAssets.saveDraw(kind, id, draws, quoted.value);
        if (!current()) return result;
        await refreshOfflineEconomy(result.kind === "recovery_required" ? result.operationId ?? null : null);
        if (result.ok && stillDisplayed()) {
          showOfflineDraw(drawResult, ok({latestDraw:result.value, inventory:ok(null), recoveredDraw:null}));
          drawResult.open = true;
        }
        return result;
      } finally {
        drawing = false;
      }
    },
    setScene(name) {
      scene = name;
      drawResult.hidden = true;
      drawResult.open = false;
      if (scene === "gacha" && runtime.offlineEconomy)
        showOfflineDraw(drawResult, runtime.offlineEconomy);
    },
    dispose() { inventoryRetry.onclick = null; },
  };
}
