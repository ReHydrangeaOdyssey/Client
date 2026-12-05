import {guardedWrite} from "../data/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../data/settings-file.js";
import {rustCore} from "../shared/rust-core.js";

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

export function saveEnemyDisplaySelection(gameAssets, selection, generation) {
  return guardedWrite(generation, async () => {
    const current = await readSettingText(FILE) ?? EMPTY;
    const result = gameAssets.updateEnemyDisplay(current, selection);
    if (!result.ok) throw new Error(result.error);
    const text = JSON.stringify(result.value);
    await writeValidatedSetting(FILE, TEMPORARY, text, checked);
    return result;
  });
}
