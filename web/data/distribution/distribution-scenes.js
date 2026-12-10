import {boundary, fail, fetchBytes, ok} from "../../shared/io.js";
import {trackDestinationWrites} from "../storage/asset-writer-state.js";
import {corruptData, invalidPublishedData} from "./distribution-errors.js";
import {cacheStaticFile, readActiveCacheName, readVerifiedScene, sceneDistributionPath, storeStaticFile,
  verifiedBytes} from "./distribution-files.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../storage/offline-store.js";
import {staticPrefix} from "./distribution-cache-names.js";
import {buildStorageParts, isActiveBuildWritable} from "../client-build/client-build-storage.js";

export const INITIAL_PROGRESS_SCENE = "assets/scene/scene_downloading.json";
export const SCENE_INDEX = "assets/scene/scene_index.json";

export function prioritizeInitialScenes(files) {
  const index = files.findIndex(entry => entry.path === SCENE_INDEX);
  const progress = files.findIndex(entry => entry.path === INITIAL_PROGRESS_SCENE);
  const priority = [index, progress].filter(position => position !== -1);
  return [...priority, ...[...files.keys()].filter(position => !priority.includes(position))];
}

export function isOptionalScene(path) {
  return /^assets\/scene\/[a-z][a-z0-9_]*\.json$/.test(path) &&
    !["assets/scene/title.json", SCENE_INDEX, INITIAL_PROGRESS_SCENE].includes(path);
}

export function createDistributionScenes({cache, manifest, plannedFiles, baseUrl, control, activeUrl, activeBuild = null}) {
  const unavailable = new Map();
  const sceneFiles = new Map();
  const repairableScenes = new Map();
  manifest.files.forEach((entry, index) => {
    if (!entry.path.startsWith("assets/scene/") || !entry.path.endsWith(".json")) return;
    if (!sceneFiles.has(entry.path)) sceneFiles.set(entry.path, entry);
    if ((entry.required_for === "scene" || (activeBuild && entry.kind === "scene_json")) &&
        isOptionalScene(entry.path))
      repairableScenes.set(entry.path, index);
  });
  const scenePaths = new Set(repairableScenes.keys());
  const readScene = (name, signal) => unavailable.get(sceneDistributionPath(name))
    ?? readVerifiedScene(cache, sceneFiles, baseUrl, name, signal);
  async function currentDistribution() {
    if (!activeBuild) return await readActiveCacheName(control, activeUrl) === staticPrefix + manifest.version;
    return activeBuild.manifestHash === manifest.version && await isActiveBuildWritable(activeBuild);
  }
  async function repairScene(name, validateScene) {
    const path = sceneDistributionPath(name);
    const index = repairableScenes.get(path);
    if (index === undefined) return {...fail("このSceneは個別に再取得できません。"), path};
    const previousFailure = unavailable.get(path);
    if (previousFailure?.kind === "invalid_published_data") return previousFailure;
    const entry = manifest.files[index];
    const result = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      if (!await currentDistribution())
        return fail("使用中の配布集合が変更されました。");
      const publishedPath = activeBuild ? `builds/${activeBuild.id}/${path}` : path;
      const bytes = await fetchBytes(publishedPath, {networkOnly:true,
        updateRevision:activeBuild?.manifestHash, limit:entry.size_bytes});
      if (bytes.diagnostic === "size_mismatch")
        return {...corruptData("scene", path, "size_mismatch"), logContext:{
          stage:"fetch_scene", expected_size:entry.size_bytes, actual_size:bytes.actualSize,
          http_status:bytes.httpStatus,
        }};
      if (!bytes.ok) return bytes;
      const verified = await verifiedBytes(bytes.value, entry, "scene");
      if (!verified.ok) return verified;
      const validated = validateScene(bytes.value, name);
      if (!validated.ok) {
        const failure = invalidPublishedData("scene", path, validated.error);
        unavailable.set(path, failure);
        return failure;
      }
      const parts = activeBuild ? buildStorageParts(activeBuild.id, path) : plannedFiles[index].parts;
      if (!await currentDistribution()) return fail("使用中の配布集合が変更されました。");
      const operationId = await allocateLocalId("operation_id");
      const saved = await trackDestinationWrites(operationId, ["./" + parts.join("/")], () =>
        storeStaticFile(parts, bytes.value, entry, "scene"));
      if (!saved.ok) return saved;
      await cacheStaticFile(cache, new URL("./" + path, baseUrl), saved.value, "application/json");
      const ready = await readVerifiedScene(cache, sceneFiles, baseUrl, name);
      if (!ready.ok) return ready;
      unavailable.delete(path);
      return ok(null);
    }));
    const outcome = result.ok ? result.value : result;
    if (!outcome.ok && outcome.path === undefined) outcome.path = path;
    return outcome;
  }
  return {unavailable, scenePaths, readScene, repairScene};
}
