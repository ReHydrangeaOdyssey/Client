import {assetPolicy} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

export function dictionaryGenerationChanged() {
  return Object.assign(new Error("Asset dictionary generation changed"),
    {supportCode: "ASSET_IMPORT_DICTIONARY_CHANGED"});
}

export function createAssetImportDictionaries(sceneAssets, generation) {
  const indexes = new Map();
  const readDictionary = async extension => {
    const key = extension.toLowerCase();
    if (!indexes.has(key)) {
      const dictionary = await sceneAssets.importDictionary(key);
      if ((dictionary?.generationId ?? null) !== generation)
        throw dictionaryGenerationChanged();
      indexes.set(key, dictionary && {
        generationId: dictionary.generationId,
        index: new (rustCore().AssetImportIndex)(dictionary.text, key),
      });
    }
    return indexes.get(key);
  };
  return {
    readDictionary,
    dispose() {
      for (const dictionary of indexes.values()) dictionary?.index.free();
    },
  };
}

export function dictionaryPlan(dictionary, file, hash, group) {
  return dictionary?.index
    ? JSON.parse(dictionary.index.plan(JSON.stringify([file.name, file.size, hash, group])))
    : assetPolicy("dictionaryImportPlan", dictionary?.text ?? "{}", file.name, file.size, hash, group);
}
