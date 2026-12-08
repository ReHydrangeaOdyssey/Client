import {validateSceneIndex} from "../scene/scene-runtime.js";
import {fail, ok} from "../shared/io.js";

const transferMismatches = new Set(["size_mismatch", "hash_mismatch", "size_or_hash_mismatch", "raw_manifest_hash_mismatch"]);

export function corruptData(type, path, diagnostic) {
  const dataName = type === "quest" ? "クエストデータ" : "ゲームデータ";
  const error = transferMismatches.has(diagnostic)
    ? "取得・保存したデータが配布時の検証情報と一致しません。対象データを再ダウンロードしてください。"
    : `${dataName}が破損しています。データを再ダウンロードしてください。`;
  return {...fail(error), kind: "corrupt", dataType: type, path, diagnostic};
}

export function missingData(type, path, diagnostic) {
  return {...fail("必要な配布ファイルが見つかりません。"), kind: "missing", dataType: type, path, diagnostic};
}

export function invalidPublishedData(type, path, diagnostic) {
  return {...fail("配布元データに不正があります。同じ配布データを再ダウンロードしても解消しません。配布元の修正が必要です。"),
    kind: "invalid_published_data", code: "PUBLISHED_DATA_INVALID", dataType: type, path, diagnostic};
}

function staticInventoryFailure({dataType, path, error}, unavailable) {
  if (unavailable.has(path)) return unavailable.get(path);
  return error === "missing_required_file"
    ? missingData(dataType, path, error)
    : invalidPublishedData(dataType, path, error);
}

export async function validateStaticSources(wasm, files, unavailable = new Map(), scenePaths = new Set()) {
  const core = new wasm.StaticSourcesCore();
  try {
    for (const [path, bytes] of files) {
      const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const result = JSON.parse(core.insert(path, input));
      if (!result.ok) {
        const error = invalidPublishedData(result.dataType, result.path, result.error);
        if (!scenePaths.has(path)) return error;
        unavailable.set(path, error);
        files.delete(path);
      }
    }
    for (const path of unavailable.keys()) core.declare_missing_scene(path);
    const result = JSON.parse(core.finish());
    if (!result.ok) return staticInventoryFailure(result, unavailable);
    const validated = await validateSceneIndex(wasm, result.value);
    return validated.ok ? ok(null) : invalidPublishedData("scene", "assets/scene/scene_index.json", validated.error);
  } finally {core.free();}
}
