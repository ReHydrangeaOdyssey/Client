import {guardedWrite} from "../data/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../data/settings-file.js";
import {rustCore} from "../shared/rust-core.js";

const FILE = "character_display_selections.json";
const TEMPORARY = "character_display_selections.pending.json";
const EMPTY = '{"schema_version":2,"selections":[]}';

function checked(text) {
  const result = JSON.parse(rustCore().character_display_selections(text));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function resolveCharacterDisplay(gameAssets, id, orientation) {
  const saved = await readSettingText(FILE) ?? EMPTY;
  return gameAssets.resolveCharacterDisplay(saved, id, orientation);
}

export async function readCharacterMovementModel(gameAssets, id, orientation) {
  return gameAssets.characterMovementModel(await readSettingText(FILE) ?? EMPTY, id, orientation);
}

export function saveCharacterDisplaySelection(gameAssets, selection, generation) {
  return update(gameAssets, selection, generation, false);
}

export function removeCharacterDisplaySelection(gameAssets, id, orientation, generation) {
  return update(gameAssets, [id, orientation], generation, true);
}

function update(gameAssets, selection, generation, remove) {
  return guardedWrite(generation, async () => {
    const saved = await readSettingText(FILE) ?? EMPTY;
    const result = gameAssets.updateCharacterDisplay(saved, selection, remove);
    if (!result.ok) throw new Error(result.error);
    await writeValidatedSetting(FILE, TEMPORARY, JSON.stringify(result.value), checked);
    return result;
  });
}
