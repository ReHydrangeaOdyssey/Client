import {assetPolicy} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {dictionaryText, FILENAME, GENERATIONS_PATH} from "./dictionary-generation-files.js";

export async function readRuntimeDictionary(readFile, extension, {optional = false, active = null, localAssetSource = false} = {}) {
  const key = extension.toLowerCase();
  const directory = active ? [...GENERATIONS_PATH, String(active.generation_id)] : ["assets", "dict"];
  const path = [...directory, key, FILENAME];
  let dictionary;
  try {dictionary=await readFile(path);}
  catch(error){
    if(error.name==="NotFoundError"){
      if(optional)return null;
      const message = localAssetSource
        ? "素材辞書が見つかりません: Client/" + path.join("/")
        : "素材辞書がブラウザー内の保存領域（OPFS）にありません: " + path.join("/");
      throw Object.assign(new Error(message, {cause: error}), {supportCode: "ASSET_DICTIONARY_MISSING"});
    }
    throw Object.assign(new Error("素材辞書を読み込めません: " + path.join("/"), {cause: error}),
      {supportCode: "ASSET_DICTIONARY_READ_FAILED"});
  }
  try {
    const text = await dictionaryText(dictionary, active?.files[key]);
    if (key === "hca") {
      const audio = new (rustCore().AudioDictionaryIndex)(text);
      return {paths:new Set(JSON.parse(audio.paths())), effects:null, audio};
    }
    const result = assetPolicy(key === "exportjson" ? "exportJsonDictionaryText" : "dictionaryText", text, extension);
    if (!result.ok) throw new Error(result.error);
    return {paths:new Set(key === "exportjson" ? result.value.paths : result.value),
      effects:key === "exportjson" ? new Map(Object.entries(result.value.effects)) : null,
      audio:null};
  }
  catch(error){
    throw Object.assign(new Error("素材辞書の内容が不正です: " + path.join("/") + "（" + error.message + "）",
      {cause: error}), {supportCode: "ASSET_DICTIONARY_INVALID"});
  }
}
