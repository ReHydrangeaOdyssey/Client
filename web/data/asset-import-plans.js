import {assetHash as contentHash} from "./asset-blob.js";
import {requireUserAssetDestinations} from "./asset-import-confirmation.js";
import {dictionaryPlan} from "./asset-import-dictionaries.js";
import {readFile} from "./asset-operation-journal.js";

export function createAssetImportPlans({readDictionary, hashAsset, generation, managed, allowOverwrite, signal}) {
  const plan = async (file, group = null) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(file.name.split(".").at(-1));
    const hash = await hashAsset(file, signal);
    const result = dictionaryPlan(dictionary, file, hash, group);
    if (!result.ok) throw new Error(result.error);
    if (result.value.status === "matched")
      requireUserAssetDestinations(result.value.paths.map(path => "./assets/" + path), managed);
    return {...result.value, generationId: generation, hash};
  };
  const preflight = async (name, size) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(name.split(".").at(-1));
    if (!dictionary) return null;
    const result = JSON.parse(dictionary.index.preflight(JSON.stringify([name, size])));
    if (!result.ok) throw new Error(result.error);
    if (result.value.status !== "matched") return null;
    const paths = result.value.paths.map(path => "./assets/" + path);
    requireUserAssetDestinations(paths, managed);
    if (await readFile(paths[0])) return null;
    return {...result.value, generationId: generation, name, size};
  };
  const readyPlan = async (item, group = null) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(item.original_filename.split(".").at(-1));
    if (!dictionary) return null;
    const match = JSON.parse(dictionary.index.plan(JSON.stringify([
      item.original_filename, item.size_bytes, item.content_sha256, group,
    ])));
    if (!match.ok) throw new Error(match.error);
    if (match.value.status === "selection_required") return match.value;
    if (match.value.status !== "matched") return null;
    const paths = match.value.paths.map(path => "./assets/" + path);
    requireUserAssetDestinations(paths, managed);
    const retainedPaths = [];
    const replacements = [];
    for (const path of paths) {
      const file = await readFile(path);
      if (!file) continue;
      const sha256 = await contentHash(file, signal);
      if (file.size === item.size_bytes && sha256 === item.content_sha256) retainedPaths.push(path);
      else replacements.push([path, sha256, file.size]);
    }
    if (replacements.length && !allowOverwrite) return null;
    return {...match.value, retainedPaths, replacements};
  };
  return {plan, preflight, readyPlan};
}
