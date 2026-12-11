import {assetPolicy, digest, fail, ok, readOpfsFileIfPresent} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {projectBuildMetadata} from "../distribution/distribution-manifest-projection.js";
import {isCatalogFeatureKind} from "../game-assets/game-assets-files.js";
import {validateStaticSources} from "../distribution/static-source-validation.js";
import {cacheDistributionManifest, manifestPlacementInput, storeStaticFile} from "../distribution/distribution-files.js";
import {checkPublishedClientBuild} from "./client-build-manifests.js";
import {buildCandidatePrefix, staticManifestPath} from "../distribution/distribution-cache-names.js";
import {buildStorageParts} from "./client-build-storage.js";
import {INITIAL_PROGRESS_SCENE, SCENE_INDEX, distributionDownloadPlan, isOptionalScene} from "../distribution/distribution-scenes.js";
import {prepareFile} from "./staging/build-file.js";
import {prepareManagedAssets} from "./staging/managed-assets.js";

function validateBuildMarkers(candidate, contents) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const page = decoder.decode(contents.get("index.html"));
  const html = new DOMParser().parseFromString(page, "text/html");
  const worker = decoder.decode(contents.get("sw.js"));
  if (html.querySelector('meta[name="client-build-id"]')?.content !== String(candidate.id) ||
      !worker.split(/\r?\n/).includes(`const CLIENT_BUILD_ID = ${candidate.id};`))
    return {...fail("起動ページまたはService WorkerのBuild IDが配布目録と一致しません。"),
      diagnostic:"client_build_id_mismatch"};
  return ok(null);
}

function initialSceneAssetSource(acquire) {
  const assets = new Map();
  let queue = Promise.resolve();
  return {
    read(path) {
      if (assets.has(path)) return assets.get(path);
      if (!acquire) throw new Error("初回準備画面の検証済み依存範囲にありません: " + path);
      const load = acquire;
      const asset = queue.then(() => load(path));
      assets.set(path, asset);
      queue = asset.then(() => undefined, () => undefined);
      return asset;
    },
    freeze() {
      acquire = null;
      return queue;
    },
    close() {
      acquire = null;
      assets.clear();
    },
  };
}

export async function stageClientBuild(candidate, scope, onProgress, {
  readSource = null, repairActive = false, allowUnavailableFeatures = false, initial = false,
  onInitialScene, signal,
} = {}) {
  signal?.throwIfAborted();
  let cacheName = buildCandidatePrefix + candidate.manifestHash;
  if (repairActive) {
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (pending || preparing || dictionaryJournal)
      return {...fail("Clientの更新または辞書の切り替えが終わってから修復してください。"),
        kind:"deferred", diagnostic:"build_or_dictionary_update_pending"};
    if (active?.id !== candidate.id || active.manifestHash !== candidate.manifestHash)
      return fail("修復するClient Buildが変更されました。");
    cacheName = active.cacheName;
  }
  const cache = await caches.open(cacheName);
  const manifest = manifestPlacementInput(candidate.manifestHash, candidate.files);
  const plan = assetPolicy(candidate.generation ? "fixedBuildPlacement" : "manifest", JSON.stringify(manifest));
  if (!plan.ok || plan.value.invalid_path || manifest.files.some(entry => entry.path === staticManifestPath))
    return fail("更新候補の配布パスが不正です。");
  const manifestUrl = new URL(staticManifestPath, scope);
  const manifestParts = buildStorageParts(candidate.id, staticManifestPath);
  const existing = await readOpfsFileIfPresent(manifestParts);
  const manifestMatches = existing && await digest(await existing.arrayBuffer()) === candidate.manifestHash;
  if (!repairActive && existing && !manifestMatches)
    return {...fail("同じBuild IDに異なる配布目録が保存されています。"), diagnostic:"client_build_manifest_conflict"};
  signal?.throwIfAborted();
  await cacheDistributionManifest(cache, manifestUrl, candidate.bytes, candidate.manifestHash);
  if (!manifestMatches) {
    const savedManifest = await storeStaticFile(manifestParts, candidate.bytes,
      {path:staticManifestPath, size_bytes:candidate.bytes.byteLength, sha256:candidate.manifestHash}, "manifest", signal);
    if (!savedManifest.ok) return savedManifest;
  }
  const contents = new Map();
  const unavailable = new Map();
  const sourceOptions = {readSource, reuseStored:repairActive || (initial && manifestMatches), signal};
  const {totalBytes, order} = distributionDownloadPlan(manifest.files, initial);
  let received = 0;
  const receivedByFile = new Map();
  const progress = () => onProgress("Clientを取得・検証中", contents.size, manifest.files.length,
    {received, total:Number.isSafeInteger(totalBytes) ? totalBytes : null});
  progress();
  const entryIndexes = new Map(manifest.files.map((entry, index) => [entry.path, index]));
  async function collect(index) {
    const entry = manifest.files[index];
    if (contents.has(entry.path)) return ok(contents.get(entry.path));
    const saved = await prepareFile(cache, candidate, entry, scope, plan.value.files[index].content_type, {
      ...sourceOptions,
      onBytes(bytes) {
        const previous = receivedByFile.get(index) ?? 0;
        if (bytes <= previous) return;
        // Count newly received bytes for each file, including when a retry starts from byte zero.
        received += bytes - previous;
        receivedByFile.set(index, bytes);
        progress();
      },
    });
    signal?.throwIfAborted();
    if (saved.ok) {
      contents.set(entry.path, saved.value);
      progress();
    }
    return saved;
  }
  async function collectBuildAsset(path) {
    const index = entryIndexes.get(path);
    if (index === undefined) throw new Error("初回準備用の素材が配布目録にありません: " + path);
    const saved = await collect(index);
    if (!saved.ok) throw new Error(saved.error);
    return {blob:new Blob([saved.value]), hash:manifest.files[index].sha256};
  }
  for (const index of order) {
    const entry = manifest.files[index];
    const saved = await collect(index);
    if (!saved.ok) {
      const scene = entry.kind === "scene_json" && isOptionalScene(entry.path);
      if (!allowUnavailableFeatures || (!scene && !isCatalogFeatureKind(entry.kind)) ||
          !["missing", "network"].includes(saved.kind)) return saved;
      await cache.delete(new URL(entry.path, scope));
      unavailable.set(entry.path, saved);
      continue;
    }
    if (initial && entry.path === INITIAL_PROGRESS_SCENE && contents.has(SCENE_INDEX) && onInitialScene) {
      const preview = initialSceneAssetSource(collectBuildAsset);
      try {
        await onInitialScene({indexBytes:contents.get(SCENE_INDEX), sceneBytes:saved.value,
          readBuildAsset:preview.read, closeBuildAssets:preview.close});
      } finally {
        await preview.freeze();
      }
    }
  }
  if (!contents.has("index.html") || !contents.has("sw.js"))
    return fail("起動ページまたはService Workerが配布目録にありません。");
  const marks = validateBuildMarkers(candidate, contents);
  if (!marks.ok) return marks;
  if (candidate.generation) projectBuildMetadata(candidate.generation, contents);
  const validated = await validateStaticSources(rustCore(), contents, unavailable, new Set(unavailable.keys()));
  signal?.throwIfAborted();
  if (!validated.ok) return validated;
  const managed = await prepareManagedAssets(cache, candidate, scope, contents, onProgress, sourceOptions, unavailable);
  signal?.throwIfAborted();
  if (!managed.ok) return managed;
  if (readSource || repairActive) return ok({cacheName, managed:managed.value});
  if (initial) return ok({cacheName, managed:managed.value, unavailable});
  const published = await checkPublishedClientBuild(candidate, signal);
  signal?.throwIfAborted();
  if (!published.ok) return published;
  if (published.value.changed)
    return {...fail("取得中に公開Buildが変わりました。"), nextCandidate:published.value};
  return ok({cacheName, managed:managed.value, unavailable});
}
