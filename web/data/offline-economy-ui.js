import {boundary, fail, ok} from "../shared/io.js";
import {userError} from "../shared/user-error.js";
import {gameDataError} from "./game-data-diagnostics.js";
import {offlineTransaction} from "./offline-store.js";
import {checkOfflineDrawStorage, prepareOfflineEconomy, readOfflineDrawReceipt} from "./offline-economy.js";

export async function showOfflineItemBalances(runtime, current) {
  const status = document.querySelector("#offline-item-balance-status");
  const list = document.querySelector("#offline-item-balance-list");
  status.textContent = "残高を確認しています…";
  list.replaceChildren();
  const read = await boundary(() => offlineTransaction(state => ({
    answer: state === undefined ? fail("オフライン経済は未初期化です。") : runtime.gameAssets.itemBalances(state),
  })));
  if (!current()) return;
  const result = read.ok ? read.value : read;
  status.textContent = result.ok ? "" :
    userError("ITEM_BALANCE_READ_FAILED", "アイテムの所持数を読み込めませんでした。", result.error);
  if (!result.ok) return;
  list.replaceChildren(...result.value.map(({name, amount}) => {
    const item = document.createElement("li");
    item.textContent = `${name}：${amount}`;
    return item;
  }));
}

export function installOfflineDrawControls(runtime, resultPanel, refreshEconomy, current, checkRevision) {
  const panel = document.querySelector("#offline-draw");
  const status = panel.querySelector("[role=status]");
  const buttons = [...panel.querySelectorAll("button[data-gacha-code]")];
  const check = panel.querySelector("#offline-draw-check-revision");
  let busy = false;
  let checking = false;
  let revision = 0;
  panel.hidden = true;
  panel.open = false;

  async function refresh() {
    const request = ++revision;
    for (const button of buttons) button.disabled = true;
    check.disabled = busy || checking;
    if (!current() || !panel.open || busy || checking) return;
    const tables = new Map(["rare", "normal"].map(kind => [kind, runtime.gameAssets.gachaReady(kind, 0)]));
    const storage = [...tables.values()].some(table => table.ok)
      ? await boundary(checkOfflineDrawStorage)
      : fail("検証済みの抽選データがありません。");
    if (!current() || revision !== request) return;
    const unavailable = [...tables].filter(([, table]) => !table.ok);
    const invalid = unavailable.filter(([, table]) => table.kind === "invalid_published_data");
    check.hidden = invalid.length === 0;
    if (unavailable.length === tables.size) {
      status.textContent = userError("GACHA_DATA_UNAVAILABLE", "ガチャに必要なデータを読み込めませんでした。", unavailable);
    } else if (!storage.ok) {
      status.textContent = userError("GACHA_STORAGE_UNAVAILABLE",
        "ガチャの結果を保存できる状態か確認できませんでした。", storage.error);
    } else {
      status.textContent = unavailable.length
        ? userError("GACHA_DATA_UNAVAILABLE", "一部のガチャに必要なデータを読み込めませんでした。", unavailable)
        : "";
    }
    for (const [kind, table] of invalid) {
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      status.textContent += `\n${currency}：${table.error}`;
    }
    for (const button of buttons) {
      const draw = runtime.gameAssets.gachaButtonDraw(button.dataset.gachaCode);
      button.disabled = !storage.ok || !draw.ok || !tables.get(draw.value.kind)?.ok;
    }
  }

  panel.ontoggle = refresh;
  check.onclick = async () => {
    if (!current() || !panel.open || busy || checking || check.hidden) return;
    checking = true;
    await refresh();
    const outcome = await boundary(checkRevision);
    checking = false;
    await refresh();
    if (!current() || !panel.open) return;
    const detail = outcome.ok ? outcome.value.userMessage : "修正版を確認できませんでした。";
    if (detail) status.textContent += `\n${detail}`;
  };
  async function draw(code, stillDisplayed) {
    if (!current() || !stillDisplayed() || busy || checking) return fail("ガチャを実行できません。");
    const drawRequest = runtime.gameAssets.gachaButtonDraw(code);
    if (!drawRequest.ok) return drawRequest;
    const {kind, id, draws} = drawRequest.value;
    busy = true;
    let result;
    try {
      await refresh();
      const quoted = await runtime.gameAssets.quoteDraw(kind, id, draws);
      if (!current() || !stillDisplayed()) return fail("画面が変更されました。");
      if (!quoted.ok) {
        result = quoted;
        return result;
      }
      const {cost, balance, free_slots} = quoted.value.capacity;
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      if (!window.confirm(`${draws}連ガチャ\n消費：${currency} ${cost}\n現在の残高：${balance}\n所持枠の空き：${free_slots}`)) return ok(null);
      result = await runtime.gameAssets.saveDraw(kind, id, draws, quoted.value);
      if (!current()) return result;
      await refreshEconomy(result.kind === "recovery_required" ? result.operationId ?? null : null);
      if (!current()) return result;
      if (result.ok) {
        showOfflineDraw(resultPanel, ok({latestDraw: result.value, inventory: ok(null), recoveredDraw: null}));
        resultPanel.open = true;
      }
      return result;
    } finally {
      busy = false;
      await refresh();
      if (current() && result && !result.ok) {
        const messages = {
          GACHA_CURRENCY_INSUFFICIENT: "ガチャに必要なアイテムが足りません。",
          GACHA_INVENTORY_FULL: "キャラクターの所持枠に空きが足りません。",
          GACHA_QUEST_REWARD_PENDING: "先にクエストの報酬を確認してください。",
          GACHA_QUOTE_CHANGED: "残高または所持枠が変わりました。もう一度内容を確認してください。",
        };
        status.textContent = messages[result.code]
          ? userError(result.code, messages[result.code], result.error)
          : result.kind === "recovery_required"
            ? userError("GACHA_RECOVERY_REQUIRED", "ガチャの保存状況を確認する必要があります。", result.error)
            : gameDataError(result, "GACHA_DRAW_FAILED", "ガチャを実行できませんでした。");
      }
    }
  }
  for (const button of buttons) button.onclick = () => {
    if (!button.disabled) void draw(button.dataset.gachaCode, () => panel.open);
  };
  return {panel, refresh, draw};
}

export function showOfflineDraw(panel, economy) {
  const receipt = economy.ok ? economy.value.latestDraw : null;
  const syncFailure = economy.ok && !economy.value.inventory.ok ? economy.value.inventory : null;
  const status = panel.querySelector("#offline-draw-status");
  const awardsList = panel.querySelector("#offline-draw-awards");
  panel.querySelector("#offline-inventory-retry").hidden = !syncFailure;
  panel.hidden = !receipt && !syncFailure;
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

export function installOfflineEconomyUI(runtime, {current, checkRevision, showError}) {
  const drawResult = document.querySelector("#offline-draw-result");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  const itemBalances = document.querySelector("#offline-item-balances");
  itemBalances.open = false;
  itemBalances.hidden = true;
  itemBalances.ontoggle = () => {
    if (itemBalances.open && current()) void showOfflineItemBalances(runtime, current);
  };
  drawResult.hidden = true;
  drawResult.open = false;
  inventoryRetry.disabled = false;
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
            inventory:receipt.ok ? ok(null) : receipt});
        })();
      if (economy.ok && economy.value === null) return;
      if (!current()) return;
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      showOfflineDraw(drawResult, economy);
      if (itemBalances.open) void showOfflineItemBalances(runtime, current);
    })().finally(() => {
      economyRefresh = null;
      if (current()) inventoryRetry.disabled = false;
    });
    return economyRefresh;
  };
  const drawControls = installOfflineDrawControls(
    runtime, drawResult, refreshOfflineEconomy, current,
    checkRevision,
  );
  inventoryRetry.onclick = async () => {
    const refreshed = await boundary(async () => {
      await refreshOfflineEconomy();
      await drawControls.refresh();
    });
    if (!refreshed.ok && current()) {
      showError(refreshed.error, "所持データの確認を完了できませんでした。", "INVENTORY_REFRESH_FAILED");
    }
  };
  return {
    refreshOfflineEconomy,
    refreshDrawControls: drawControls.refresh,
    drawFromScene(code) {
      const scene = runtime.active;
      return drawControls.draw(code, () => scene?.scene === "gacha" && runtime.active === scene);
    },
    show() {
      itemBalances.hidden = false;
      drawControls.panel.hidden = false;
    },
    dispose() { inventoryRetry.onclick = null; },
  };
}
