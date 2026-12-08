import {boundary, digest, fail, fetchBytes, ok} from "../shared/io.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {corruptData, invalidPublishedData} from "./data-validation.js";
import {readVerifiedScene, storeStaticFile} from "./distribution-files.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {staticPrefix} from "./distribution-cache-names.js";

export function createDistributionScenes({cache, manifest, plannedFiles, baseUrl, control, activeUrl}) {
  const unavailable = new Map();
  const scenePaths = new Set(manifest.files.filter(entry =>
    entry.required_for === "scene" && entry.path.startsWith("assets/scene/") && entry.path.endsWith(".json") &&
    !["assets/scene/title.json", "assets/scene/scene_index.json"].includes(entry.path))
    .map(entry => entry.path));
  const readScene = name => unavailable.get("assets/scene/" + name + ".json")
    ?? readVerifiedScene(cache, manifest.files, baseUrl, name);
  async function repairScene(name, validateScene) {
    const path = "assets/scene/" + name + ".json";
    if (!scenePaths.has(path)) return fail("このSceneは個別に再取得できません。");
    const previousFailure = unavailable.get(path);
    if (previousFailure?.kind === "invalid_published_data") return previousFailure;
    const index = manifest.files.findIndex(entry => entry.path === path);
    const entry = manifest.files[index];
    const result = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      const current = await control.match(activeUrl);
      if (!current || await current.text() !== staticPrefix + manifest.version)
        return fail("使用中の配布集合が変更されました。");
      const bytes = await fetchBytes(path, {networkOnly: true, limit: entry.size_bytes});
      if (!bytes.ok) return bytes;
      if (bytes.value.byteLength !== entry.size_bytes || await digest(bytes.value) !== entry.sha256)
        return corruptData("scene", path, "size_or_hash_mismatch");
      const validated = validateScene(bytes.value, name);
      if (!validated.ok) {
        const failure = invalidPublishedData("scene", path, validated.error);
        unavailable.set(path, failure);
        return failure;
      }
      const parts = plannedFiles[index].parts;
      const operationId = await allocateLocalId("operation_id");
      const saved = await trackDestinationWrites(operationId, ["./" + parts.join("/")], () =>
        storeStaticFile(parts, bytes.value, entry, "scene"));
      if (!saved.ok) return saved;
      await cache.put(new URL("./" + path, baseUrl), new Response(saved.value, {
        headers: {"Content-Type": "application/json"},
      }));
      const ready = await readVerifiedScene(cache, manifest.files, baseUrl, name);
      if (!ready.ok) return ready;
      unavailable.delete(path);
      return ok(null);
    }));
    return result.ok ? result.value : result;
  }
  return {unavailable, scenePaths, readScene, repairScene};
}
