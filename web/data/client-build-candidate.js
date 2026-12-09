import {assetPolicy, digest, fail, fetchBytes, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "./asset-source.js";
import {decodeFile, parseGameAssetsManifest} from "./game-assets-files.js";
import {validateStaticSources} from "./data-validation.js";
import {cacheDistributionManifest, cacheStaticFile, manifestPlacementInput, storeStaticFile,
  verifiedBytes, verifyCachedStaticFile} from "./distribution-files.js";
import {checkPublishedClientBuild} from "./distribution-metadata.js";
import {buildCandidatePrefix, staticManifestPath} from "./distribution-cache-names.js";
import {buildStorageParts, openBuildFile} from "./client-build-storage.js";

async function prepareFile(cache, candidate, entry, scope, contentType, readSource) {
  const url = new URL(entry.path, scope);
  let collected = await verifyCachedStaticFile(cache, url, entry, "static");
  if (!collected.ok) {
    const publishedPath = candidate.generation ? `builds/${candidate.id}/${entry.path}` : entry.path;
    collected = readSource ? await readSource(entry)
      : await fetchBytes(publishedPath, {updateRevision:candidate.manifestHash, limit:entry.size_bytes});
    if (!collected.ok) return collected;
    const verified = await verifiedBytes(collected.value, entry, "static");
    if (!verified.ok) return verified;
    await cacheStaticFile(cache, url, collected.value, contentType);
    collected = await verifyCachedStaticFile(cache, url, entry, "static");
    if (!collected.ok) return collected;
  }
  return storeStaticFile(buildStorageParts(candidate.id, entry.path), collected.value, entry, "static");
}

function projectBuildMetadata(candidate, contents) {
  if (!candidate.generation) return;
  const encode = value => new TextEncoder().encode(JSON.stringify(value));
  contents.set(GAME_ASSETS_SOURCE_PATH, encode({
    schema_version:2, commit_sha:candidate.generation.game_assets_commit_sha, release_tag:null,
  }));
  contents.set(GAME_ASSETS_MANIFEST_PATH, encode({
    schema_version:1, files:candidate.generation.files.filter(entry =>
      entry.path.startsWith("./assets/") && entry.kind !== "scene_index"),
  }));
}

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

async function prepareManagedAssets(cache, candidate, scope, contents, onProgress, readSource) {
  const raw = contents.get(GAME_ASSETS_MANIFEST_PATH);
  if (!raw) return fail("GameAssets全量目録がありません。");
  const wasm = rustCore();
  const parsed = parseGameAssetsManifest(wasm, raw);
  if (!parsed.ok) return parsed;
  const staticEntries = new Map(candidate.files.map(entry => [entry.path, entry]));
  const files = Object.create(null);
  const entries = parsed.value.files;
  onProgress("ゲームデータを取得・検証中", 0, entries.length);
  for (const [index, entry] of entries.entries()) {
    const path = entry.path.slice(2);
    const shared = staticEntries.get(entry.path);
    if (shared && (shared.sha256 !== entry.sha256 || shared.size_bytes !== entry.size_bytes))
      return {...fail("静的配布目録とGameAssets全量目録が一致しません。"), path};
    const saved = await prepareFile(cache, candidate, {...entry, path}, scope, "application/octet-stream", readSource);
    if (!saved.ok) return saved;
    const decoded = await decodeFile(wasm, entry, saved.value, files, false);
    if (!decoded.ok) return decoded;
    onProgress("ゲームデータを取得・検証中", index + 1, entries.length);
  }
  const core = new wasm.GameAssetsCore();
  try {
    const result = JSON.parse(core.validate(parsed.value.text, JSON.stringify(files)));
    if (!result.ok) return result;
    const features = JSON.parse(core.revision_feature_status());
    if (!features.ok) return features;
    return ok({revision:await digest(raw), entries, manifest:parsed.value.text, files});
  } finally {
    core.free();
  }
}

export async function stageClientBuild(candidate, scope, onProgress, {readSource = null} = {}) {
  const cacheName = buildCandidatePrefix + candidate.manifestHash;
  const cache = await caches.open(cacheName);
  const manifest = manifestPlacementInput(candidate.manifestHash, candidate.files);
  const plan = assetPolicy("manifest", JSON.stringify(manifest));
  if (!plan.ok || plan.value.invalid_path || manifest.files.some(entry => entry.path === staticManifestPath))
    return fail("更新候補の配布パスが不正です。");
  const manifestUrl = new URL(staticManifestPath, scope);
  const existing = await openBuildFile(candidate.id, staticManifestPath).catch(error => {
    if (error.name !== "NotFoundError") throw error;
    return null;
  });
  if (existing && await digest(await existing.arrayBuffer()) !== candidate.manifestHash)
    return {...fail("同じBuild IDに異なる配布目録が保存されています。"), diagnostic:"client_build_manifest_conflict"};
  await cacheDistributionManifest(cache, manifestUrl, candidate.bytes, candidate.manifestHash);
  const savedManifest = await storeStaticFile(buildStorageParts(candidate.id, staticManifestPath),
    candidate.bytes, {path:staticManifestPath, size_bytes:candidate.bytes.byteLength, sha256:candidate.manifestHash}, "manifest");
  if (!savedManifest.ok) return savedManifest;
  const contents = new Map();
  onProgress("Clientを取得・検証中", 0, manifest.files.length);
  for (const [index, entry] of manifest.files.entries()) {
    const saved = await prepareFile(cache, candidate, entry, scope, plan.value.files[index].content_type, readSource);
    if (!saved.ok) return saved;
    contents.set(entry.path, saved.value);
    onProgress("Clientを取得・検証中", index + 1, manifest.files.length);
  }
  if (!contents.has("index.html") || !contents.has("sw.js"))
    return fail("起動ページまたはService Workerが配布目録にありません。");
  const marks = validateBuildMarkers(candidate, contents);
  if (!marks.ok) return marks;
  projectBuildMetadata(candidate, contents);
  const validated = await validateStaticSources(rustCore(), contents);
  if (!validated.ok) return validated;
  const managed = await prepareManagedAssets(cache, candidate, scope, contents, onProgress, readSource);
  if (!managed.ok) return managed;
  if (readSource) return ok({cacheName, managed:managed.value});
  const published = await checkPublishedClientBuild(candidate);
  if (!published.ok) return published;
  if (published.value.changed)
    return {...fail("取得中に公開Buildが変わりました。"), nextCandidate:published.value};
  return ok({cacheName, managed:managed.value});
}
