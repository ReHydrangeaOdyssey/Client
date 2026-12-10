import {assetPolicy, opfsDirectory, writeFile} from "../../shared/io.js";
import {requireSettledAssetOperations} from "../asset-operation-guard.js";
import {readFile} from "../asset-operation-journal.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../offline-store.js";

export async function assetPreferences() {
  const file = await readFile("./config.cnf");
  const result = assetPolicy("localAssetPreferences", file ? await file.text() : "");
  return result.ok ? result.value : {};
}

export function saveAssetPreference(name, value) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await requireSettledAssetOperations();
    const previous = await readFile("./config.cnf");
    const parsed = assetPolicy("localAssetPreferences", previous ? await previous.text() : "");
    if (!parsed.ok) throw new Error(parsed.error);
    const updated = {...parsed.value, [name]: value};
    const text = Object.entries(updated).map(([key, enabled]) => `${key}: ${enabled}\n`).join("");
    const checked = assetPolicy("localAssetPreferences", text);
    if (!checked.ok || checked.value[name] !== value) throw new Error("Invalid asset setting");
    await writeFile(await opfsDirectory([]), "config.cnf", text);
    const saved = await readFile("./config.cnf");
    if (!saved || await saved.text() !== text) throw new Error("Asset settings readback failed");
  });
}
