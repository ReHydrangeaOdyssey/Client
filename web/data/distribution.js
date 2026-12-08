import {CHARACTER_FALLBACK} from "./asset-source.js";
import {corruptData, missingData} from "./data-validation.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {boundary, fail, assetPolicy, ok} from "../shared/io.js";
import {requestActivation, waitForWorker} from "./distribution-worker.js";
import {readDistributionManifest} from "./distribution-metadata.js";
import {persistDistributionFiles, verifyPublishedFiles} from "./distribution-persistence.js";
import {collectDistributionFiles} from "./distribution-downloads.js";
import {createDistributionScenes} from "./distribution-scenes.js";
import {recoverStaticRevision} from "./distribution-recovery.js";
import {activeCacheKey, staticUpdateJournalKey, activeCacheName, revisionPattern, stagingPrefix, staticPrefix} from "./distribution-cache-names.js";

let rejectedCandidate;

export {activateStagedDistribution} from "./distribution-activation.js";
export {readVerifiedScene} from "./distribution-files.js";
export {checkDistributionRevision} from "./distribution-metadata.js";

export async function prepareDistribution({networkOnly = false, clientBuildId = null, validateCandidate,
  onProgress = () => {}, onInitial = () => {}, signal, expectedRevision = null} = {}) {
  const result=await boundary(()=>withLocks(ASSET_STORAGE_WRITE_LOCKS,()=>prepare({networkOnly,clientBuildId,validateCandidate,onProgress,onInitial,signal,expectedRevision})));
  return result.ok?result.value:result;
}
async function prepare({networkOnly,clientBuildId,validateCandidate,onProgress,onInitial,signal,expectedRevision}) {
  const stageRevision = expectedRevision !== null;
  if (stageRevision && !networkOnly) return fail("修正版の配布目録を再確認できませんでした。");
  onProgress("配布目録を確認中", 0, null);
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const baseUrl = location.href;
  const manifestPath = "static_manifest.json";
  if (clientBuildId === null && !stageRevision)
    return {...corruptData("manifest", "index.html", "missing_client_build_id"),
      code: "CLIENT_DISTRIBUTION_MANIFEST_MISSING",
      startupMessage: "起動ページのビルド情報がありません。テスト配信の最初のページから開き直してください。"};
  const manifestUrl = new URL("./" + manifestPath, baseUrl);
  const control = await caches.open(activeCacheName);
  await recoverStaticRevision(control, baseUrl);
  const activeUrl = new URL(activeCacheKey, baseUrl);
  const active = await control.match(activeUrl);
  const activeName = active ? await active.text() : null;
  if (activeName === null) onInitial();
  if (activeName !== null && (!activeName.startsWith(staticPrefix) || !revisionPattern.test(activeName.slice(staticPrefix.length))))
    return {...corruptData("manifest", manifestPath, "invalid_active_reference"),
      logContext:{stage:"validate_active_reference", has_active:true, redownload:networkOnly, ready:"client"}};
  const reuseActive = activeName !== null && !networkOnly;
  const verified = await readDistributionManifest({
    activeName, reuseActive, manifestPath, manifestUrl, networkOnly, limit: limit.value,
    signal, stageRevision, expectedRevision, clientBuildId,
  });
  if (!verified.ok) return verified;
  const {bytes: manifestBytes, manifestHash, identity, manifest, planned, files} = verified.value;
  if (!reuseActive && rejectedCandidate?.manifestUrl === manifestUrl.href &&
      rejectedCandidate.manifestHash === manifestHash && rejectedCandidate.validateCandidate === validateCandidate)
    return rejectedCandidate.failure;
  const result = await boundary(async () => {
    if (!stageRevision && activeName !== null && activeName !== staticPrefix + manifest.version)
      return fail("異なるVersionへの更新は未対応です。現在の保存データを保持しました。");
    const cache = await caches.open(staticPrefix + manifest.version);
    const {unavailable, scenePaths, readScene, repairScene} = createDistributionScenes({
      cache, manifest, plannedFiles: planned.files, baseUrl, control, activeUrl,
    });
    const journalUrl = new URL(staticUpdateJournalKey, baseUrl);
    const journal = reuseActive || stageRevision ? null : {
      operation_id: await allocateLocalId("operation_id"),
      target_identity: {unit: "client", version: manifest.version},
      base_active_revision: activeName,
      manifest_path: manifestPath,
      manifest_sha256: manifestHash,
      files: manifest.files,
    };
    const recordStage = stage => control.put(journalUrl, Response.json({...journal, stage}));
    if (journal) await recordStage("staging");
    const stagingName = stagingPrefix + manifestHash;
    const stagingCache = reuseActive ? null : await caches.open(stagingName);
    const priorCache = stageRevision && activeName ? await caches.open(activeName) : null;
    const collected = await collectDistributionFiles({
      files: manifest.files, baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision,
      signal, onProgress, scenePaths, unavailable,
    });
    if (!collected.ok) return collected;
    const staged = collected.value;
    if (typeof validateCandidate !== "function") return fail("Candidate schema validator is required");
    const validated = await validateCandidate(staged, unavailable, scenePaths);
    signal?.throwIfAborted();
    if (!validated.ok) {
      if (!reuseActive && unavailable.size === 0 && validated.kind === "invalid_published_data") {
        rejectedCandidate = {manifestUrl: manifestUrl.href, manifestHash, validateCandidate, failure: validated};
      }
      return validated;
    }
    if (stageRevision) {
      if (unavailable.size) return unavailable.values().next().value;
      await stagingCache.put(manifestUrl, new Response(manifestBytes, {
        headers: {"Content-Type": "application/json", "X-ReORSG-Manifest-SHA256":manifestHash},
      }));
      const sharedAssets = files.filter(entry => entry.path === CHARACTER_FALLBACK ||
        (entry.path.startsWith("./assets/scene/") && entry.path.endsWith(".json") &&
         entry.path !== "./assets/scene/scene_index.json"));
      return ok({version:manifestHash, clientBuildId:identity.client_build_id, sharedAssets});
    }
    const readJson = path => JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(staged.get(path)));
    const runtimeConfig = readJson("runtime_config.json");
    const sceneIndex = readJson("assets/scene/scene_index.json");
    const sourcePath = "game_assets_source.json";
    const gameAssetsSource = staged.has(sourcePath) ? readJson(sourcePath) : null;
    const gameAssetsMetadata = {
      manifest: staged.get("game_assets_manifest.json"),
      dictionaryDigests: staged.get("asset_dictionary_sha256.json"),
    };
    const distribution = {...manifest, runtimeConfig, sceneIndex, gameAssetsSource, gameAssetsMetadata,
      gameDataIdentity:identity.game_data, readScene, repairScene};
    if (reuseActive) {
      const record = await control.match(journalUrl);
      const pending = record ? await record.json().catch(() => null) : null;
      if (pending?.stage === "verified" &&
          Number.isSafeInteger(pending.operation_id) && pending.operation_id > 0 &&
          pending.target_identity?.unit === "client" &&
          pending.target_identity.version === manifest.version &&
          pending.manifest_sha256 === manifestHash) {
        const verified = await verifyPublishedFiles(manifest, planned, unavailable);
        if (!verified.ok) return verified;
        await control.put(journalUrl, Response.json({...pending, stage: "committed"}));
      }
      return ok(distribution);
    }
    const written = await persistDistributionFiles({
      cache, manifest, planned, staged, unavailable, operationId: journal.operation_id, onProgress,
    });
    if (!written.ok) return written;
    // The completion marker is published only after the entire immutable set is verified.
    await cache.put(manifestUrl, new Response(manifestBytes, {
      headers: {"Content-Type": "application/json", "X-ReORSG-Manifest-SHA256": manifestHash},
    }));
    await recordStage("verified");
    const workerContext = {stage:"activate_service_worker", api:"service_worker",
      manifest_sha256:manifestHash, operation_id:journal.operation_id, has_active:activeName !== null};
    const workerResult = await boundary(async () => {
      const registration = await navigator.serviceWorker.register("./sw.js", {scope: "./"});
      await waitForWorker(signal);
      return registration.active;
    });
    if (!workerResult.ok) return {...workerResult, logContext:workerContext, exception:workerResult.exception};
    const worker = workerResult.value;
    if (!worker) return {...fail("オフライン起動を有効にできませんでした"),
      diagnostic:"service_worker_inactive", logContext:workerContext};
    const current = await control.match(activeUrl);
    if ((current ? await current.text() : null) !== activeName)
      return fail("保存済み配布の参照が変更されました。再試行してください。");
    const activated = await requestActivation(worker, manifest.version, journal.operation_id);
    if (!activated) return {...fail("オフライン保存の確定に失敗しました"),
      diagnostic:"service_worker_activation_failed", logContext:workerContext};
    await recordStage("committed");
    await caches.delete(stagingName);
    return ok(distribution);
  });
  return result.ok ? result.value : result;
}
