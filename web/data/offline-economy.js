import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {deletionPolicy, offlineTransaction, withLocks} from "./offline-store.js";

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

function checkedInventory(state) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state), "economyInventory", "[]"));
  if (!result.ok) throw new Error(result.error);
  return result.value.answer;
}

export async function prepareOfflineEconomy(initialState) {
  return withLocks(["offline-economy-write", "reorsg-data-write"], async () => {
    const copy = await inventoryCopy();
    const inventory = await offlineTransaction((state, control, initialized) => {
      deletionPolicy("guard", control, null);
      if (state !== undefined)
        return {answer: checkedInventory(state), economyInitialized: true};
      if (initialized !== undefined || copy)
        throw new Error("オフライン経済の正本が見つかりません。初期化せず復旧を待機します。");
      const initial = initialState();
      if (!initial.ok) throw new Error(initial.error);
      return {state: initial.value, answer: checkedInventory(initial.value), economyInitialized: true};
    }, true);

    const synced = await boundary(async () => {
      const text = JSON.stringify(inventory);
      if (copy && await (await copy.getFile()).text() === text) return;
      const directory = await opfsDirectory(INVENTORY_PATH, true);
      await writeFile(directory, INVENTORY_FILE, text);
      const saved = await (await directory.getFileHandle(INVENTORY_FILE)).getFile();
      if (await saved.text() !== text) throw new Error("所持データの保存内容を確認できません。");
    });
    return {state: ok(null), inventory: synced.ok ? ok(null) : fail(synced.error)};
  });
}
