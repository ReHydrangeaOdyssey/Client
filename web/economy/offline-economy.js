import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {ASSET_STORAGE_WRITE_LOCKS, deletionPolicy, offlineTransaction, requireBuildWritesAllowed, withLocks} from "../data/offline-store.js";

const INVENTORY_PATH = ["settings", "gacha"];
const INVENTORY_FILE = "owned_characters.json";

async function inventoryCopy() {
  try {
    const directory = await opfsDirectory(INVENTORY_PATH);
    return await directory.getFileHandle(INVENTORY_FILE);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

function economyOperation(state, operation, ...args) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state ?? null), operation, JSON.stringify(args)));
  if (!result.ok) throw Object.assign(new Error(result.error), {supportCode: result.code});
  return result.value;
}

function checkedInventory(state) {
  return economyOperation(state, "economyInventory").answer;
}

async function synchronizeInventory(inventory, copy) {
  const text = JSON.stringify(inventory);
  if (copy && await (await copy.getFile()).text() === text) return false;
  await requireBuildWritesAllowed();
  const directory = await opfsDirectory(INVENTORY_PATH, true);
  await writeFile(directory, INVENTORY_FILE, text);
  const saved = await (await directory.getFileHandle(INVENTORY_FILE)).getFile();
  if (await saved.text() !== text) throw new Error("所持データの保存内容を確認できません。");
  return true;
}

function observedTimeMilliseconds() {
  const clock = globalThis.performance;
  if (typeof clock?.now !== "function" || clock.timeOrigin === undefined) return Date.now();
  const origin = clock.timeOrigin;
  const elapsed = clock.now();
  return Number.isFinite(origin) && Number.isFinite(elapsed) ? origin + elapsed : null;
}

function drawSnapshot(state, inventory = checkedInventory(state)) {
  return {inventory, balances:state.balances,
    history:economyOperation(state, "gachaReceiptHistory").answer};
}

async function finishDrawSnapshot(snapshot, readCopy, {repair = true} = {}) {
  if (!snapshot) return null;
  const synced = await boundary(async () => {
    const copy = await readCopy();
    if (repair) return synchronizeInventory(snapshot.inventory, copy);
    if (copy && await (await copy.getFile()).text() === JSON.stringify(snapshot.inventory)) return false;
    throw new Error("所持データの同期が必要です。");
  });
  return {
    state: ok(null), inventory: synced.ok ? ok(null) : synced,
    receiptIds: snapshot.history.ids,
    owned: synced.ok ? snapshot.inventory : null,
    balances: synced.ok ? snapshot.balances : null,
    recoveredDraw: synced.ok && synced.value ? snapshot.history.latest : null,
    latestDraw: synced.ok ? snapshot.history.latest : null,
  };
}

function requireUninitializedEconomy(initialized, copy) {
  if (initialized !== undefined || copy)
    throw new Error("オフライン経済の正本が見つかりません。初期化せず復旧を待機します。");
}

export function readOfflineDrawHistory() {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {snapshot, initialized} = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      return {answer:{snapshot:state === undefined ? null : drawSnapshot(state), initialized}};
    });
    if (!snapshot) requireUninitializedEconomy(initialized, await inventoryCopy());
    return finishDrawSnapshot(snapshot, inventoryCopy);
  }, {wait:true});
}

export function readOfflineHomeProgress(project) {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const copy = await inventoryCopy();
    return offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      if (state !== undefined) return {answer:project(state)};
      requireUninitializedEconomy(initialized, copy);
      return {answer:ok(null)};
    });
  }, {wait:true});
}

export async function prepareOfflineEconomy(initialState) {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const copy = await inventoryCopy();
    const snapshot = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      if (state !== undefined)
        return {answer:drawSnapshot(state), economyInitialized:true};
      requireUninitializedEconomy(initialized, copy);
      if (!initialState) return {answer: null};
      const initial = initialState();
      if (!initial.ok) throw new Error(initial.error);
      return {state: initial.value, answer:drawSnapshot(initial.value), economyInitialized:true};
    }, true);

    return finishDrawSnapshot(snapshot, () => copy);
  });
}

export async function checkOfflineDrawStorage(currency = null, draws = null) {
  return withLocks(["reorsg-quest-run", "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {inventory, quote} = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer: {
        inventory: economyOperation(state, "gachaInventory").answer,
        quote: currency === null ? null : economyOperation(state, "gachaPreflight", currency, draws).answer,
      }};
    });
    const copy = await inventoryCopy();
    if (!copy || await (await copy.getFile()).text() !== JSON.stringify(inventory))
      throw new Error("所持データの同期が必要です。");
    return quote;
  });
}

export async function readOfflineDrawReceipt(operationId, {includeSnapshot = false} = {}) {
  return withLocks(["offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const snapshot = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      const inventory = checkedInventory(state);
      const receipt = economyOperation(state, "gachaReceipt", operationId).answer;
      if (receipt === null) return {answer:includeSnapshot ? {receipt, ...drawSnapshot(state, inventory)} : null};
      const economy = includeSnapshot ? drawSnapshot(state, inventory) : {inventory};
      return {answer:{...economy, receipt}};
    });
    if (!snapshot || snapshot.receipt === null) {
      const missing = {...fail("確定済みの抽選結果が見つかりません。"), kind:"receipt_missing"};
      if (!snapshot) return missing;
      return {...missing, snapshot:await finishDrawSnapshot(snapshot, inventoryCopy, {repair:false})};
    }
    const repaired = await boundary(async () => synchronizeInventory(snapshot.inventory, await inventoryCopy()));
    if (!repaired.ok) return Object.assign(repaired, {kind:"recovery_required", operationId});
    return ok(includeSnapshot ? {receipt:snapshot.receipt, receiptIds:snapshot.history.ids,
      owned:snapshot.inventory, balances:snapshot.balances, repaired:repaired.value} : snapshot.receipt);
  }, {wait:true});
}

export async function saveOfflineDraw({
  currency, draws, prepareDraw, verifyTable, playerId = "0", readPlayerId = () => playerId,
  operationId, quote = null,
}) {
  if (operationId !== undefined) return fail("確定済みの抽選結果は照会操作で取得してください。");
  return withLocks(["reorsg-quest-run", "offline-economy-write", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    verifyTable?.();
    const inventory = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      return {answer:checkedInventory(state)};
    });
    const repaired = await boundary(async () => synchronizeInventory(inventory, await inventoryCopy()));
    if (!repaired.ok) return Object.assign(repaired, {kind:"recovery_required"});
    const admitted = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      verifyTable?.();
      economyOperation(state, "gachaPreflight", currency, draws, quote);
      const timeUs = economyOperation(state, "gachaClock", observedTimeMilliseconds()).answer;
      const capturedPlayer = economyOperation(state, "gachaPlayerId", readPlayerId()).answer;
      const issued = economyOperation(state, "allocateGacha");
      return {state: issued.state, answer: {id: issued.answer, timeUs, playerId: capturedPlayer}};
    }, true);
    const seeded = JSON.parse(rustCore().offline_gacha_seed(admitted.timeUs, admitted.playerId));
    if (!seeded.ok) throw new Error(seeded.error);
    const seed = seeded.value;
    const proposal = await prepareDraw({...admitted, seed});
    if (proposal.character_ids?.length !== draws) throw new Error("抽選結果の件数が一致しません。");
    const committed = await offlineTransaction((state, control) => {
      deletionPolicy("guard", control, null);
      verifyTable?.();
      economyOperation(state, "gachaPreflight", currency, draws, quote, admitted.id);
      const result = economyOperation(state, "commitGacha", {
        ...proposal, currency, operation_id: admitted.id, time_us: admitted.timeUs,
        seed, player_id: admitted.playerId,
      });
      return {state: result.state, answer: {receipt: result.answer, inventory: checkedInventory(result.state)}};
    }, true);
    const synced = await boundary(() => synchronizeInventory(committed.inventory, null));
    if (!synced.ok) return Object.assign(synced, {kind:"recovery_required", operationId:admitted.id});
    return ok(committed.receipt);
  });
}
