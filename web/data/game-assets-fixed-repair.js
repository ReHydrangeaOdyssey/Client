import {allocateLocalId} from "./offline-store.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {buildStorageParts, selectedClientBuild} from "./client-build-storage.js";
import {cacheStaticFile, storeStaticFile} from "./distribution-files.js";
import {checkedBytes, decodeFile, FEATURE_FILES} from "./game-assets-files.js";
import {boundary, fail, fetchBytes, ok} from "../shared/io.js";
import {distributionBaseUrl} from "../shared/distribution-url.js";

// Caller holds the game data and asset storage writer locks.
export async function repairFixedFeatureFiles(wasm, build, entries, failures, files, onProgress, signal) {
  const active = () => {
    const current = selectedClientBuild();
    return current?.id === build.id && current.manifestHash === build.manifestHash &&
      current.cacheName === build.cacheName;
  };
  await requireSettledAssetOperations();
  if (!active()) throw new Error("使用中のBuildが変更されました。");
  const indexed = new Map(entries.filter(entry => FEATURE_FILES.has(entry.kind)).map(entry => [entry.path, entry]));
  const remaining = [];
  const cache = await caches.open(build.cacheName);
  const baseUrl = distributionBaseUrl();
  const task = "不足しているゲームデータを再取得中";
  onProgress(task, 0, failures.length);
  for (const [index, failure] of failures.entries()) {
    signal?.throwIfAborted();
    const entry = indexed.get(failure.path);
    if (!entry || !["missing", "corrupt"].includes(failure.kind)) {
      remaining.push(failure);
      continue;
    }
    const repaired = await boundary(async () => {
      if (!active()) return fail("使用中のBuildが変更されました。");
      const path = entry.path.slice(2);
      const received = await fetchBytes(`builds/${build.id}/${path}`, {
        updateRevision:build.manifestHash, limit:entry.size_bytes, signal,
      });
      if (!received.ok) return received;
      const verified = await checkedBytes(entry, received.value);
      if (!verified.ok) return verified;
      const decodedFiles = {};
      const decoded = await decodeFile(wasm, entry, verified.value, decodedFiles, false);
      if (!decoded.ok) return decoded;
      signal?.throwIfAborted();
      if (!active()) return fail("使用中のBuildが変更されました。");
      const parts = buildStorageParts(build.id, path);
      const operationId = await allocateLocalId("operation_id");
      const saved = await trackDestinationWrites(operationId, ["./" + parts.join("/")], () =>
        storeStaticFile(parts, verified.value, entry, "game_assets"));
      if (!saved.ok) return saved;
      await cacheStaticFile(cache, new URL(path, baseUrl), saved.value, "application/json");
      Object.assign(files, decodedFiles);
      return ok(null);
    });
    signal?.throwIfAborted();
    const outcome = repaired.ok ? repaired.value : repaired;
    if (!outcome.ok) remaining.push({...outcome, path:entry.path});
    onProgress(task, index + 1, failures.length);
  }
  return remaining;
}
