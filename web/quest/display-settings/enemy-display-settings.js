import {guardedWrite, QUEST_IDLE_ASSET_WRITE_LOCKS} from "../../data/storage/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../../data/storage/settings-file.js";
import {rustCore} from "../../shared/rust-core.js";

const FILE = "enemy_display_selections.json";
const TEMPORARY = "enemy_display_selections.pending.json";
const EMPTY = '{"schema_version":1,"selections":[]}';

function checked(text) {
  const result = JSON.parse(rustCore().enemy_display_selections(text));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readEnemyDisplaySettings() {
  return checked(await readSettingText(FILE) ?? EMPTY);
}

export async function readEnemyMovementModel(gameAssets, questId, enemyId, orientation) {
  return gameAssets.enemyMovementModel(await readSettingText(FILE) ?? EMPTY, questId, enemyId, orientation);
}

export function saveEnemyDisplaySelection(gameAssets, selection, generation, current) {
  return update(gameAssets, selection, generation, false, current);
}

export function removeEnemyDisplaySelection(gameAssets, key, generation, current, selected) {
  return update(gameAssets, selected ?? key, generation, true, current);
}

function update(gameAssets, selection, generation, remove, stillCurrent = () => true) {
  return guardedWrite(generation, async () => {
    const current = await readSettingText(FILE) ?? EMPTY;
    if (!stillCurrent()) throw new Error("表示設定の画面が変わりました。");
    const result = remove ? gameAssets.removeEnemyDisplay(current, selection) : gameAssets.updateEnemyDisplay(current, selection);
    if (!result.ok) throw new Error(result.error);
    const text = JSON.stringify(result.value);
    await writeValidatedSetting(FILE, TEMPORARY, text, checked, stillCurrent);
    return result;
  }, QUEST_IDLE_ASSET_WRITE_LOCKS);
}
