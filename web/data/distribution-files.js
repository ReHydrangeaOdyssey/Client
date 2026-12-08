import {assetPolicy, digest, ok, opfsDirectory} from "../shared/io.js";
import {writeAssetBlob} from "./asset-blob.js";
import {corruptData, missingData} from "./data-validation.js";
import {staticManifestPath} from "./distribution-cache-names.js";

export const manifestHashHeader = "X-ReORSG-Manifest-SHA256";

export async function readActiveCacheName(control, url) {
  const active = await control.match(url);
  return active ? active.text() : null;
}

export function writeStaticJournalStage(control, url, journal, stage) {
  return control.put(url, Response.json({...journal, stage}));
}

export function cacheDistributionManifest(cache, url, bytes, sha256) {
  return cache.put(url, new Response(bytes, {
    headers:{"Content-Type":"application/json", [manifestHashHeader]:sha256},
  }));
}

export function cacheStaticFile(cache, url, bytes, contentType) {
  return cache.put(url, new Response(bytes, {headers:{"Content-Type":contentType}}));
}

export function relativeManifestFiles(files) {
  return files.map(entry => ({...entry, path:entry.path.slice(2)}));
}

export async function verifiedBytes(body, entry, kind) {
  const isBlob = body instanceof Blob;
  const actualSize = isBlob ? body.size : body.byteLength;
  const logContext = {stage:"verify_file", expected_size:entry.size_bytes, actual_size:actualSize,
    expected_sha256:entry.sha256};
  if (actualSize !== entry.size_bytes) return {...corruptData(kind, entry.path, "size_mismatch"), logContext};
  const bytes = isBlob ? await body.arrayBuffer() : body;
  const actual = await digest(bytes);
  if (actual !== entry.sha256) return {...corruptData(kind, entry.path, "hash_mismatch"),
    logContext:{...logContext, actual_sha256:actual}};
  return ok(bytes);
}

export async function staticInventory(cache, version, baseUrl) {
  const response = await cache.match(new URL("./" + staticManifestPath, baseUrl));
  if (!response) throw new Error("対象の起動用配布目録が見つかりません。");
  const bytes = await response.arrayBuffer();
  if (await digest(bytes) !== version) throw new Error("起動用配布目録の照合に失敗しました。");
  const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  const identity = assetPolicy("staticManifestV2", text);
  if (!identity.ok) throw new Error(identity.error);
  const files = relativeManifestFiles(JSON.parse(text).files);
  const plan = assetPolicy("manifest", JSON.stringify({version, files}));
  if (!plan.ok || plan.value.invalid_path) throw new Error("安全に配置できない起動ファイルがあります。");
  return {files:new Map(files.map((entry, index) => [entry.path, {...entry, ...plan.value.files[index]}])), bytes};
}

export async function staticFile(parts) {
  try {
    const directory = await opfsDirectory(parts.slice(0, -1));
    return await (await directory.getFileHandle(parts.at(-1))).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function cacheFile(cache, entry, baseUrl) {
  if (!entry) throw new Error("必須の起動ファイルが配布目録にありません。");
  const response = await cache.match(new URL("./" + entry.path, baseUrl));
  if (!response) throw new Error("起動ファイルがありません: " + entry.path);
  const result = await verifiedBytes(await response.blob(), entry, "static");
  if (!result.ok) throw new Error("起動ファイルの照合に失敗しました: " + entry.path);
  return result.value;
}

export async function storeStaticFile(parts, bytes, entry, kind) {
  const parent = await opfsDirectory(parts.slice(0, -1), true);
  const {handle} = await writeAssetBlob(parent, parts.at(-1), new Blob([bytes]), undefined, entry.sha256);
  return verifiedBytes(await handle.getFile(), entry, kind);
}

export async function storeCachedStaticFile(cache, entry, baseUrl) {
  const bytes = await cacheFile(cache, entry, baseUrl);
  const saved = await storeStaticFile(entry.parts, bytes, entry, "static");
  if (!saved.ok) throw new Error(saved.error);
}

export function sceneDistributionPath(name) {
  return "assets/scene/" + name + ".json";
}

export async function verifyCachedStaticFile(cache, url, entry, kind, missing = "missing_cached_file") {
  const response = await cache.match(url);
  if (!response) return missingData(kind, entry.path, missing);
  return verifiedBytes(await response.blob(), entry, kind);
}

export async function readVerifiedScene(cache, files, baseUrl, name) {
  const path = sceneDistributionPath(name);
  const entry = files.find(file => file.path === path);
  if (!entry) return corruptData("scene", path, "unlisted_scene");
  return verifyCachedStaticFile(cache, new URL("./" + path, baseUrl), entry, "scene", "missing_file");
}
