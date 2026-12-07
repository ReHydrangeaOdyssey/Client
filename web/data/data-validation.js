import {validateSceneIndex} from "../scene/scene-runtime.js";
import {fail, ok} from "../shared/io.js";

export function corruptData(type, path, diagnostic) {
  const error = type === "quest"
    ? "クエストデータが破損しています。データを再ダウンロードしてください。"
    : "ゲームデータが破損しています。データを再ダウンロードしてください。";
  return {...fail(error), kind: "corrupt", dataType: type, path, diagnostic};
}

export function missingData(type, path, diagnostic) {
  return {...fail("必要な配布ファイルが見つかりません。"), kind: "missing", dataType: type, path, diagnostic};
}

export function invalidPublishedData(type, path, diagnostic) {
  return {...fail("配布元データに不正があります。同じ配布データを再ダウンロードしても解消しません。配布元の修正が必要です。"),
    kind: "invalid_published_data", dataType: type, path, diagnostic};
}

export function validateQuest(wasm, text, itemIds, path) {
  const result = JSON.parse(wasm.validate_quest(text, JSON.stringify(itemIds)));
  return result.ok ? result : corruptData("quest", path, result.error);
}

export function validateSkills(wasm, text, path) {
  const result = JSON.parse(wasm.validate_skill_sources(text));
  return result.ok ? result : corruptData("skill", path, result.error);
}

export async function validateStaticSources(wasm, files, unavailable = new Map(), scenePaths = new Set()) {
  const core = new wasm.StaticSourcesCore();
  try {
    for (const [path, bytes] of files) {
      const result=JSON.parse(core.insert(path,new Uint8Array(bytes)));
      if (!result.ok) {
        const error = corruptData(result.dataType, result.path, result.error);
        if (!scenePaths.has(path)) return error;
        unavailable.set(path, error);
        files.delete(path);
      }
    }
    for (const path of unavailable.keys()) core.declare_missing_scene(path);
    const result=JSON.parse(core.finish());
    if(!result.ok)return corruptData(result.dataType,result.path,result.error);
    const validated=await validateSceneIndex(wasm,result.value);
    return validated.ok?ok(null):corruptData("scene","assets/scene/scene_index.json",validated.error);
  } finally {core.free();}
}
