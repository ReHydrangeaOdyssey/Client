import {assetPolicy, boundary, digest, fail, fetchBytes, ok, readBoundedBody} from "../shared/io.js";
import {DICTIONARY_DIGESTS_PATH, GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "./asset-source.js";
import {rustCore} from "../shared/rust-core.js";
import {corruptData, invalidPublishedData, missingData} from "./data-validation.js";
import {buildCandidatePrefix, staticManifestPath, staticPrefix} from "./distribution-cache-names.js";
import {manifestHashHeader, manifestPlacementInput, verifiedBytes} from "./distribution-files.js";

export function readStagedDistributionMetadata(staged) {
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const readJson = path => JSON.parse(decoder.decode(staged.get(path)));
  const runtimeConfig = readJson("runtime_config.json");
  const sceneIndex = readJson("assets/scene/scene_index.json");
  const gameAssetsSource = staged.has(GAME_ASSETS_SOURCE_PATH) ? readJson(GAME_ASSETS_SOURCE_PATH) : null;
  return {
    runtimeConfig, sceneIndex, gameAssetsSource,
    gameAssetsMetadata:{
      manifest:staged.get(GAME_ASSETS_MANIFEST_PATH),
      dictionaryDigests:staged.get(DICTIONARY_DIGESTS_PATH),
    },
  };
}

export async function checkPublishedClientBuild(activeBuild, signal) {
  const path = staticManifestPath;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes(path, {updateManifest:true, limit:limit.value, signal});
  if (!received.ok) return {...received, diagnostic:received.diagnostic ?? "manifest_request_failed"};
  const manifestHash = await digest(received.value);
  const measured = {actual_sha256:manifestHash, expected_sha256:activeBuild?.manifestHash};
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return {...corruptData("manifest", path, "invalid_json"), ...measured};
  const parsed = await boundary(() => JSON.parse(decoded.value));
  if (!parsed.ok) return {...corruptData("manifest", path, "invalid_json"), ...measured};
  const versioned = parsed.value?.schema_version === 3;
  const identity = assetPolicy(versioned ? "staticManifestV3" : "staticManifestV2", decoded.value, null);
  if (!identity.ok) return {...corruptData("manifest", path, identity.error), ...measured};
  const id = identity.value.client_build_id;
  if (activeBuild?.id === id && activeBuild.manifestHash !== manifestHash)
    return {...corruptData("manifest", path, "client_build_manifest_conflict"), ...measured, actual_build_id:id};
  if (versioned) {
    const fixedPath = `builds/${id}/${path}`;
    const fixed = await fetchBytes(fixedPath, {updateManifest:true, limit:limit.value, signal});
    if (!fixed.ok) return fixed;
    const lookup = new Uint8Array(fixed.value);
    const latest = new Uint8Array(received.value);
    if (lookup.length !== latest.length || lookup.some((byte, index) => byte !== latest[index])) {
      const actual = await digest(fixed.value);
      signal?.throwIfAborted();
      return {...corruptData("manifest", fixedPath, "fixed_build_manifest_conflict"), actual_build_id:id,
        logContext:{stage:"compare_published_and_fixed_manifest", expected_sha256:manifestHash,
          actual_sha256:actual, expected_size:latest.length, actual_size:lookup.length}};
    }
  }
  return ok({id, manifestHash, changed:activeBuild?.id !== id,
    bytes:received.value, files:parsed.value.files, generation:versioned ? identity.value : null});
}

export async function readFixedClientBuild(activeBuild, signal, initialScope) {
  const {id, manifestHash} = activeBuild;
  if (!Number.isSafeInteger(id) || id < 1 || !/^[a-f0-9]{64}$/.test(manifestHash))
    return corruptData("manifest", staticManifestPath, "invalid_active_reference");
  const path = `builds/${id}/${staticManifestPath}`;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = initialScope
    ? await readInitialCandidateManifest(manifestHash, initialScope, limit.value, signal)
    : await fetchBytes(path, {updateManifest:true, limit:limit.value, signal});
  signal?.throwIfAborted();
  const context = {source:initialScope ? "cache" : "network", expected_sha256:manifestHash, expected_build_id:id};
  if (received.diagnostic === "size_mismatch")
    return {...corruptData("manifest", path, "json_size_limit_exceeded"),
      logContext:{...context, stage:"read_fixed_manifest", actual_size:received.actualSize}};
  if (!received.ok) return {...received, exception:received.exception, path:received.path ?? path,
    kind:received.httpStatus === 410 ? "missing" : received.kind,
    logContext:{...context, stage:"read_fixed_manifest"}};
  const actual = await digest(received.value);
  signal?.throwIfAborted();
  const corrupt = (diagnostic, detail = {}) => ({...corruptData("manifest", path, diagnostic),
    logContext:{...context, stage:"verify_fixed_manifest", actual_sha256:actual,
      actual_size:received.value.byteLength, ...detail}});
  if (actual !== manifestHash) return corrupt("raw_manifest_hash_mismatch");
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return {...corrupt("invalid_utf8"), exception:decoded.exception};
  const parsed = assetPolicy("staticManifestV3", decoded.value);
  if (!parsed.ok) return corrupt(parsed.error);
  if (parsed.value.client_build_id !== id)
    return corrupt("client_build_id_mismatch", {actual_build_id:parsed.value.client_build_id});
  return ok({id, manifestHash, bytes:received.value, files:parsed.value.files, generation:parsed.value});
}

async function readInitialCandidateManifest(hash, scope, limit, signal) {
  const cache = await caches.open(buildCandidatePrefix + hash);
  const response = await cache.match(new URL(staticManifestPath, scope));
  if (!response) return missingData("manifest", staticManifestPath, "initial_candidate_manifest_missing");
  signal?.throwIfAborted();
  const read = await boundary(() => readBoundedBody(response, limit, undefined, signal));
  signal?.throwIfAborted();
  return read.ok ? read.value : read;
}

function clientBuildUpdateRequired(path, currentId, publishedId) {
  return {...fail("別のClient Buildが公開されています。現在のBuildを保持しました。"),
    kind:"deferred", code:"CLIENT_BUILD_UPDATE_REQUIRED", path,
    logContext:{expected_build_id:currentId, actual_build_id:publishedId}};
}

export async function checkDistributionRevision(currentGameData, activeBuild) {
  const path = staticManifestPath;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes(path, {networkOnly:true, limit:limit.value});
  if (!received.ok) return received;
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return corruptData("manifest", path, "invalid_json");
  const document = await boundary(() => JSON.parse(decoded.value));
  if (!document.ok) return corruptData("manifest", path, "invalid_json");
  if (document.value?.schema_version === 3) {
    const identity = assetPolicy("staticManifestV3", decoded.value);
    if (!identity.ok) return corruptData("manifest", path, identity.error);
    if (activeBuild?.id !== identity.value.client_build_id)
      return clientBuildUpdateRequired(path, activeBuild?.id, identity.value.client_build_id);
    return await digest(received.value) === activeBuild.manifestHash ? ok({changed:false})
      : corruptData("manifest", path, "client_build_manifest_conflict");
  }
  const identity = assetPolicy("staticManifestV2", decoded.value, currentGameData);
  if (!identity.ok) return corruptData("manifest", path, identity.error);
  const staticRevision = await digest(received.value);
  if (activeBuild && identity.value.client_build_id !== activeBuild.id)
    return clientBuildUpdateRequired(path, activeBuild.id, identity.value.client_build_id);
  if (activeBuild && staticRevision !== activeBuild.manifestHash)
    return corruptData("manifest", path, "client_build_manifest_conflict");
  if (!identity.value.game_data_changed) return ok({changed:false});
  const metadata = identity.value.game_data;
  for (const required of [GAME_ASSETS_SOURCE_PATH, GAME_ASSETS_MANIFEST_PATH]) {
    if (!metadata.some(entry => entry.path === required))
      return missingData("game_assets", required, "missing_manifest_entry");
  }
  const files = new Map();
  for (const entry of metadata) {
    const verified = await verifyRevisionMetadata(entry, limit.value);
    if (!verified.ok) return verified;
    files.set(entry.path, verified.value);
  }
  return ok({changed:true, staticRevision, source:files.get(GAME_ASSETS_SOURCE_PATH).metadata,
    manifest:files.get(GAME_ASSETS_MANIFEST_PATH).bytes});
}

async function verifyRevisionMetadata(entry, jsonLimit) {
  const {path, size_bytes: size} = entry;
  const received = await fetchBytes(path, {networkOnly:true, limit:Math.min(size, jsonLimit)});
  if (received.diagnostic === "size_mismatch") return corruptData("game_assets", path, "size_mismatch");
  if (!received.ok) return received;
  const verified = await verifiedBytes(received.value, entry, "game_assets");
  if (!verified.ok) return corruptData("game_assets", path, verified.diagnostic);
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(verified.value));
  if (!decoded.ok) return invalidPublishedData("game_assets", path, "invalid_utf8");
  const validated = path === GAME_ASSETS_MANIFEST_PATH
    ? JSON.parse(rustCore().validate_game_assets_manifest(decoded.value))
    : assetPolicy(path === GAME_ASSETS_SOURCE_PATH ? "sourceText" : "dictionaryDigests", decoded.value);
  return validated.ok ? ok({metadata:validated.value, bytes:verified.value})
    : invalidPublishedData("game_assets", path, validated.error);
}

export async function readDistributionManifest({
  activeName, reuseActive, manifestPath, manifestUrl, networkOnly, limit,
  signal, stageRevision, expectedRevision, clientBuildId, activeBuild,
}) {
  const context = {source:reuseActive ? "active_cache" : "network",
    has_active:activeName !== null, redownload:networkOnly, ready:"client"};
  const corrupt = (diagnostic, stage, extra = {}, path = manifestPath) => ({
    ...corruptData("manifest", path, diagnostic), logContext:{...context, stage, ...extra},
  });
  let downloaded;
  let savedManifestHash;
  if (reuseActive) {
    const activeCache = await caches.open(activeName);
    const saved = await activeCache.match(manifestUrl);
    if (!saved) return {...missingData("manifest", manifestPath, "missing_cached_file"),
      logContext:{...context, stage:"read_manifest"}};
    savedManifestHash = saved.headers.get(manifestHashHeader);
    downloaded = await readBoundedBody(saved, limit);
  } else {
    downloaded = await fetchBytes(manifestPath, {networkOnly, limit: limit, signal});
    signal?.throwIfAborted();
  }
  if (!reuseActive && downloaded.kind === "missing")
    return {...downloaded, dataType:"manifest", diagnostic:"missing_published_manifest",
      code: "CLIENT_DISTRIBUTION_MANIFEST_MISSING",
      logContext:{...context, stage:"fetch_manifest"},
      startupMessage: "起動に必要な配布目録がサーバーにありません。テスト配信をビルドし直し、最初のページから開いてください。"};
  if (downloaded.diagnostic === "size_mismatch")
    return corrupt("json_size_limit_exceeded", "read_manifest", {
      expected_size:limit, actual_size:downloaded.actualSize, http_status:downloaded.httpStatus,
    });
  if (!downloaded.ok) return {...downloaded, dataType:"manifest", exception:downloaded.exception,
    logContext:{...context, stage:"fetch_manifest"}};
  const manifestHash = await digest(downloaded.value);
  const measured = {actual_size:downloaded.value.byteLength, actual_sha256:manifestHash,
    http_status:downloaded.httpStatus};
  if (stageRevision && expectedRevision !== manifestHash)
    return {...fail("確認中に配布目録が更新されました。もう一度修正版を確認してください。"),
      dataType:"manifest", path:manifestPath, diagnostic:"revision_changed_during_download",
      logContext:{...context, ...measured, stage:"compare_candidate_revision", expected_sha256:expectedRevision}};
  if (reuseActive && savedManifestHash !== manifestHash)
    return corrupt("raw_manifest_hash_mismatch", "verify_manifest_hash",
      {...measured, expected_sha256:savedManifestHash, active_revision:activeName?.slice(staticPrefix.length)});
  const parsed = await boundary(() => new TextDecoder("utf-8", {fatal: true}).decode(downloaded.value));
  if (!parsed.ok) return {...corrupt("invalid_json", "decode_manifest", measured), exception:parsed.exception};
  const document = await boundary(() => JSON.parse(parsed.value));
  if (!document.ok) return corrupt("invalid_json", "decode_manifest", measured);
  const versioned = document.value?.schema_version === 3;
  const identity = assetPolicy(versioned ? "staticManifestV3" : "staticManifestV2", parsed.value);
  if (!identity.ok) return corrupt(identity.error, "validate_manifest_schema", measured);
  if (versioned && (!activeBuild || !reuseActive || stageRevision))
    return corrupt("missing_verified_build_reference", "select_fixed_build", measured);
  if (versioned && (activeBuild.id !== identity.value.client_build_id || activeBuild.manifestHash !== manifestHash))
    return corrupt("active_build_manifest_conflict", "select_fixed_build",
      {...measured, expected_build_id:activeBuild.id, actual_build_id:identity.value.client_build_id,
        expected_sha256:activeBuild.manifestHash});
  if (!stageRevision && String(identity.value.client_build_id) !== clientBuildId)
    return corrupt("client_build_id_mismatch", "compare_build_ids",
      {...measured, expected_build_id:Number(clientBuildId), actual_build_id:identity.value.client_build_id});
  const {files} = versioned ? identity.value : document.value;
  const manifest = manifestPlacementInput(manifestHash, files);
  if (manifest.files.some(entry => entry.path === manifestPath))
    return corrupt("invalid_manifest_entry", "validate_manifest_entries", measured);
  const planned = assetPolicy(versioned ? "fixedBuildPlacement" : "manifest", JSON.stringify(manifest));
  if (!planned.ok) return corrupt(planned.error, "plan_manifest_paths", measured);
  if (planned.value.invalid_path) return corrupt("unmanaged_asset_path", "plan_manifest_paths", measured, planned.value.invalid_path);
  return ok({bytes: downloaded.value, manifestHash, identity: identity.value, manifest, planned: planned.value, files, versioned});
}
