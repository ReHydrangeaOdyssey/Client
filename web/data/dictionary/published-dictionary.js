import {assetPolicy, digest} from "../../shared/io.js";
import {GENERATIONS_PATH} from "./dictionary-generation-files.js";

export async function dictionaryText(file, expected) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("AssetDictionary exceeds the JSON size limit");
  if (expected?.size_bytes !== undefined && file.size !== expected.size_bytes) throw new Error("AssetDictionary size mismatch");
  const bytes = await file.arrayBuffer();
  if (expected && await digest(bytes) !== expected.sha256) throw new Error("AssetDictionary SHA-256 mismatch");
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}

export async function verifyPublishedDictionary(active, readFile) {
  const root = [...GENERATIONS_PATH, String(active.generation_id)];
  const paths = new Map();
  let path = [...root, "asset_dictionary_manifest.json"];
  try {
    const text = await dictionaryText(await readFile(path), {sha256:active.manifest_sha256});
    const checked = assetPolicy("storedDictionaryManifest", text, active);
    if (!checked.ok) throw new Error(checked.error);
    for (const file of checked.value) {
      const parts = file.path.split("/");
      path = [...root, ...parts];
      const content = await dictionaryText(await readFile(path), file);
      const dictionary = assetPolicy("dictionaryReleasePathEntries", content, parts[0]);
      if (!dictionary.ok) throw new Error(dictionary.error);
      for (const [key, destination] of dictionary.value) {
        if (paths.has(key)) throw new Error("invalid_or_duplicate_dictionary_path");
        paths.set(key, destination);
      }
    }
    return paths;
  } catch (error) {
    const code = error.name === "NotFoundError" ? "ASSET_DICTIONARY_MISSING" : "ASSET_DICTIONARY_INVALID";
    const assetPath = path.join("/");
    throw Object.assign(new Error("配布辞書を検証できません: " + assetPath + "（" + error.message + "）",
      {cause:error}), {supportCode:code, assetPath});
  }
}
