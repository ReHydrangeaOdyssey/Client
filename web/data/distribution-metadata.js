import {assetPolicy, boundary, digest, fail, fetchBytes, ok, readBoundedBody} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {corruptData, invalidPublishedData, missingData} from "./data-validation.js";

export async function checkDistributionRevision(currentGameData) {
  const path = "static_manifest.json";
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes(path, {networkOnly:true, limit:limit.value});
  if (!received.ok) return received;
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return corruptData("manifest", path, "invalid_json");
  const identity = assetPolicy("staticManifestV2", decoded.value, currentGameData);
  if (!identity.ok) return corruptData("manifest", path, identity.error);
  if (!identity.value.game_data_changed) return ok({changed:false});
  const metadata = identity.value.game_data;
  for (const required of ["game_assets_source.json", "game_assets_manifest.json"]) {
    if (!metadata.some(entry => entry.path === required))
      return missingData("game_assets", required, "missing_manifest_entry");
  }
  const files = new Map();
  for (const entry of metadata) {
    const verified = await verifyRevisionMetadata(entry, limit.value);
    if (!verified.ok) return verified;
    files.set(entry.path, verified.value);
  }
  return ok({changed:true, staticRevision:await digest(received.value), source:files.get("game_assets_source.json").metadata,
    manifest:files.get("game_assets_manifest.json").bytes});
}

async function verifyRevisionMetadata(entry, jsonLimit) {
  const {path, size_bytes: size, sha256} = entry;
  const received = await fetchBytes(path, {networkOnly:true, limit:Math.min(size, jsonLimit)});
  if (received.diagnostic === "size_mismatch") return corruptData("game_assets", path, "size_mismatch");
  if (!received.ok) return received;
  if (received.value.byteLength !== size) return corruptData("game_assets", path, "size_mismatch");
  if (await digest(received.value) !== sha256) return corruptData("game_assets", path, "hash_mismatch");
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return invalidPublishedData("game_assets", path, "invalid_utf8");
  const validated = path === "game_assets_manifest.json"
    ? JSON.parse(rustCore().validate_game_assets_manifest(decoded.value))
    : assetPolicy(path === "game_assets_source.json" ? "sourceText" : "dictionaryDigests", decoded.value);
  return validated.ok ? ok({metadata:validated.value, bytes:received.value})
    : invalidPublishedData("game_assets", path, validated.error);
}

export async function readDistributionManifest({
  activeName, reuseActive, manifestPath, manifestUrl, networkOnly, limit,
  signal, stageRevision, expectedRevision, clientBuildId,
}) {
  let downloaded;
  let savedManifestHash;
  if (reuseActive) {
    const activeCache = await caches.open(activeName);
    const saved = await activeCache.match(manifestUrl);
    if (!saved) return missingData("manifest", manifestPath, "missing_cached_file");
    savedManifestHash = saved.headers.get("X-ReORSG-Manifest-SHA256");
    downloaded = await readBoundedBody(saved, limit);
  } else {
    downloaded = await fetchBytes(manifestPath, {networkOnly, limit: limit, signal});
    signal?.throwIfAborted();
  }
  if (!reuseActive && downloaded.kind === "missing")
    return {...downloaded, code: "CLIENT_DISTRIBUTION_MANIFEST_MISSING",
      startupMessage: "起動に必要な配布目録がサーバーにありません。テスト配信をビルドし直し、最初のページから開いてください。"};
  if (downloaded.diagnostic === "size_mismatch")
    return corruptData("manifest", manifestPath, "json_size_limit_exceeded");
  if (!downloaded.ok) return downloaded;
  const manifestHash = await digest(downloaded.value);
  if (stageRevision && expectedRevision !== manifestHash)
    return fail("確認中に配布目録が更新されました。もう一度修正版を確認してください。");
  if (reuseActive && savedManifestHash !== manifestHash)
    return corruptData("manifest", manifestPath, "raw_manifest_hash_mismatch");
  const parsed = await boundary(() => new TextDecoder("utf-8", {fatal: true}).decode(downloaded.value));
  if (!parsed.ok) return corruptData("manifest", manifestPath, "invalid_json");
  const identity = assetPolicy("staticManifestV2", parsed.value);
  if (!identity.ok) return corruptData("manifest", manifestPath, identity.error);
  if (!stageRevision && String(identity.value.client_build_id) !== clientBuildId)
    return corruptData("manifest", manifestPath, "client_build_id_mismatch");
  const {files} = JSON.parse(parsed.value);
  const manifest = {version: manifestHash, files: files.map(entry => ({...entry, path: entry.path.slice(2)}))};
  if (manifest.files.some(entry => entry.path === manifestPath))
    return corruptData("manifest", manifestPath, "invalid_manifest_entry");
  const planned = assetPolicy("manifest", JSON.stringify(manifest));
  if (!planned.ok) return corruptData("manifest", manifestPath, planned.error);
  if (planned.value.invalid_path) return corruptData("manifest", planned.value.invalid_path, "unmanaged_asset_path");
  return ok({bytes: downloaded.value, manifestHash, identity: identity.value, manifest, planned: planned.value, files});
}
