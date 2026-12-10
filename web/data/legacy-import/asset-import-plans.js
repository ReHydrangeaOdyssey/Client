import {assetHash as contentHash} from "../storage/asset-blob.js";
import {requireUserAssetDestinations} from "./asset-import-confirmation.js";
import {dictionaryPlan, dictionaryPreflight} from "./asset-import-dictionaries.js";
import {readFile} from "../storage/asset-operation-journal.js";

export function createAssetImportPlans({readDictionary, hashAsset, generation, managed, allowOverwrite, signal}) {
  const candidatePaths = async ({name, size}) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(name.split(".").at(-1));
    if (!dictionary) return [];
    const result = JSON.parse(dictionary.index.candidate_paths(JSON.stringify([name, size])));
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  const checkedPaths = match => {
    const paths = match.paths.map(path => "./assets/" + path);
    requireUserAssetDestinations(paths, managed);
    return paths;
  };
  const plan = async (file, group = null) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(file.name.split(".").at(-1));
    const hash = await hashAsset(file, signal);
    const result = dictionaryPlan(dictionary, file, hash, group);
    if (!result.ok) throw new Error(result.error);
    if (result.value.status === "matched") checkedPaths(result.value);
    return {...result.value, generationId: generation, hash};
  };
  const preflight = async (name, size) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(name.split(".").at(-1));
    if (!dictionary) return null;
    const result = dictionaryPreflight(dictionary, name, size);
    if (!result.ok) throw new Error(result.error);
    if (result.value.status !== "matched") return null;
    const paths = checkedPaths(result.value);
    if (await readFile(paths[0])) return null;
    return {...result.value, generationId: generation, name, size};
  };
  const readyPlan = async (item, group = null) => {
    signal.throwIfAborted();
    const dictionary = await readDictionary(item.original_filename.split(".").at(-1));
    if (!dictionary) return null;
    const match = dictionaryPlan(dictionary, {name: item.original_filename, size: item.size_bytes},
      item.content_sha256, group);
    if (!match.ok) throw new Error(match.error);
    if (match.value.status === "selection_required") return match.value;
    if (match.value.status !== "matched") return null;
    const paths = checkedPaths(match.value);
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
  return {plan, preflight, readyPlan, candidatePaths};
}
