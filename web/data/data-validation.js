import {SceneRuntime} from "../scene/scene-runtime.js";
import {fail, ok} from "../shared/io.js";

export function corruptData(type, path, diagnostic) {
  const error = type === "quest"
    ? "クエストデータが破損しています。データを再ダウンロードしてください。"
    : "ゲームデータが破損しています。データを再ダウンロードしてください。";
  return {...fail(error), kind: "corrupt", dataType: type, path, diagnostic};
}

export function validateQuest(wasm, text, enemyIds, itemIds, path) {
  const result = JSON.parse(wasm.validate_quest(text, JSON.stringify(enemyIds), JSON.stringify(itemIds)));
  return result.ok ? result : corruptData("quest", path, result.error);
}

export function validateSkills(wasm, text, path) {
  const result = JSON.parse(wasm.validate_skill_sources(text));
  return result.ok ? result : corruptData("skill", path, result.error);
}

export async function validateStaticSources(wasm, files) {
  const core = new wasm.StaticSourcesCore();
  try {
    for (const [path, bytes] of files) {
      const result=JSON.parse(core.insert(path,new Uint8Array(bytes)));
      if(!result.ok)return corruptData(result.dataType,result.path,result.error);
    }
    const result=JSON.parse(core.finish());
    if(!result.ok)return corruptData(result.dataType,result.path,result.error);
    const validated=await new SceneRuntime(wasm,{}).setIndex(result.value);
    return validated.ok?ok(null):corruptData("scene","assets/scene/scene_index.json",validated.error);
  } finally {core.free();}
}
