import {assetPolicy, boundary, digest, fail, fetchBytes, ok, opfsDirectory, readBoundedBody, readDirectoryFile, readOpfsFileIfPresent,
  writeFile} from "../../shared/io.js";
import {GENERATIONS_PATH, prepareVersionedDictionary, readActiveRecord, syncDictionaryPointer} from "./dictionary-generation.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {verifiedBytes} from "../distribution/distribution-files.js";
import {corruptData, invalidPublishedData} from "../distribution/distribution-errors.js";
import {requireSettledAssetOperations} from "../storage/asset-operation-guard.js";
import {isActiveBuildWritable, selectedClientBuild} from "../client-build/client-build-storage.js";

const manifestName = "asset_dictionary_manifest.json";
const extraExtensions = new Set(["css", "html", "js", "json"]);
const decoder = new TextDecoder("utf-8", {fatal:true});
const initialCacheName = hash => "reorsg-initial-dictionary-" + hash;

export function clearInitialDictionaryCache(hash) {
  return caches.delete(initialCacheName(hash));
}

async function cachedDictionaryBytes(cache, url, limit, signal) {
  const response = await cache.match(url);
  if (!response) return null;
  const read = await boundary(() => readBoundedBody(response, limit, undefined, signal));
  signal?.throwIfAborted();
  return read.ok && read.value.ok ? read.value.value : null;
}

async function fetchFile(path, limit, signal, onBytes) {
  const request = () => fetchBytes(path, {dictionaryRelease:true, limit, signal, onBytes});
  const first = await request();
  signal?.throwIfAborted();
  return ["network", "missing"].includes(first.kind) && !first.diagnostic ? request() : first;
}

function manifestHashConflict(message, path, expected, actual, version) {
  return {...fail(message), path, diagnostic:"dictionary_manifest_conflict",
    logContext:{stage:"verify_dictionary_manifest_hash", expected_sha256:expected,
      actual_sha256:actual, expected_dictionary_version:version}};
}

function validateReleaseJson(bytes, path, extension) {
  let text;
  try { text = decoder.decode(bytes); }
  catch (exception) {
    return {...invalidPublishedData("dictionary", path, "invalid_utf8"), exception,
      logContext:{stage:"decode_dictionary_json"}};
  }
  const parsed = extension === undefined
    ? assetPolicy("dictionaryManifestV1", text)
    : assetPolicy("dictionaryReleaseText", text, extension);
  if (parsed.ok) return parsed;
  return {...invalidPublishedData("dictionary", path,
    extension === undefined ? "invalid_dictionary_manifest" : "invalid_dictionary_schema"),
    logContext:{stage:"validate_dictionary_json", candidate_diagnostic:parsed.error}};
}

export async function checkDictionaryRelease(signal, pinned, initialScope) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  if (pinned) {
    const {version, hash, generation_id:generationId} = pinned;
    if (!Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9]{64}$/.test(hash) ||
        (generationId !== undefined && (!Number.isSafeInteger(generationId) || generationId < 1)))
      return {...fail("保存した辞書の再開情報が不正です。"), diagnostic:"invalid_initial_dictionary_reference"};
    const prefix = `dictionaries/${version}/`;
    const path = prefix + manifestName;
    const local = generationId === undefined ? null : await readMatchingInitialManifest(generationId, hash, limit.value, signal);
    const cache = !local && initialScope && await caches.open(initialCacheName(hash));
    const cached = cache && await cachedDictionaryBytes(cache, new URL(path, initialScope), limit.value, signal);
    const verified = local ?? (cached && await digest(cached) === hash ? cached : null);
    const fixed = verified ? ok(verified) : await fetchFile(path, limit.value, signal);
    if (!fixed.ok) return fixed;
    const actual = verified ? hash : await digest(fixed.value);
    signal?.throwIfAborted();
    if (actual !== hash)
      return manifestHashConflict("固定辞書目録が最初に確認した内容と一致しません。", path, hash, actual, version);
    const parsed = validateReleaseJson(fixed.value, path);
    if (!parsed.ok) return parsed;
    if (parsed.value.dictionary_version !== version)
      return {...fail("固定辞書目録の世代が一致しません。"), diagnostic:"dictionary_manifest_conflict"};
    return ok({manifest:parsed.value, prefix, hash, bytes:fixed.value});
  }
  const latest = await fetchFile(manifestName, limit.value, signal);
  if (!latest.ok) return latest;
  const parsed = validateReleaseJson(latest.value, manifestName);
  if (!parsed.ok) return parsed;
  const manifest = parsed.value;
  const prefix = `dictionaries/${manifest.dictionary_version}/`;
  const immutable = await fetchFile(prefix + manifestName, limit.value, signal);
  if (!immutable.ok) return immutable;
  const hash = await digest(latest.value);
  const actual = await digest(immutable.value);
  signal?.throwIfAborted();
  if (hash !== actual)
    return manifestHashConflict("最新辞書目録と固定世代の目録が一致しません。", prefix + manifestName,
      hash, actual, manifest.dictionary_version);
  return ok({manifest, prefix, hash, bytes:immutable.value});
}

async function readMatchingInitialManifest(generationId, hash, limit, signal) {
  signal?.throwIfAborted();
  const manifest = await readOpfsFileIfPresent([...GENERATIONS_PATH, String(generationId), manifestName]);
  if (!manifest || manifest.size > limit) return null;
  const bytes = await manifest.arrayBuffer();
  const actualHash = await digest(bytes);
  signal?.throwIfAborted();
  return actualHash === hash ? bytes : null;
}

async function readMatchingDictionary(parts, entry) {
  const file = await readOpfsFileIfPresent([...parts, ...entry.path.split("/")]);
  if (!file) return null;
  const checked = await verifiedBytes(file, entry, "dictionary");
  return checked.ok ? checked : null;
}

async function acquireReleaseFiles(release, signal, progress, localParts = null, initialStage = null) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const oversized = release.manifest.files.find(entry => entry.size_bytes > limit.value);
  if (oversized)
    return {...invalidPublishedData("dictionary", release.prefix + oversized.path, "dictionary_size_limit_exceeded"),
      logContext:{stage:"validate_dictionary_file_size", expected_size:limit.value, actual_size:oversized.size_bytes}};
  const files = new Map();
  const total = release.manifest.files.length;
  const totalBytes = release.manifest.files.reduce((sum, entry) => sum + entry.size_bytes, 0);
  let received = 0;
  const report = () => progress("素材辞書を取得・検証中", files.size, total,
    {received, total:Number.isSafeInteger(totalBytes) ? totalBytes : null});
  report();
  for (const entry of release.manifest.files) {
    signal?.throwIfAborted();
    const path = release.prefix + entry.path;
    let verified = localParts && await readMatchingDictionary(localParts, entry);
    const stagedUrl = initialStage && new URL(path, initialStage.scope);
    let fromStage = false;
    if (!verified && stagedUrl) {
      const cached = await cachedDictionaryBytes(initialStage.cache, stagedUrl, entry.size_bytes, signal);
      const checked = cached && await verifiedBytes(cached, entry, "dictionary");
      if (checked?.ok) {
        verified = checked;
        fromStage = true;
      }
    }
    if (!verified) {
      let fileReceived = 0;
      const result = await fetchFile(path, entry.size_bytes, signal, bytes => {
        if (bytes <= fileReceived) return;
        // Count only bytes beyond the largest prefix received for this file.
        received += bytes - fileReceived;
        fileReceived = bytes;
        report();
      });
      if (result.diagnostic === "size_mismatch")
        return {...corruptData("dictionary", path, result.diagnostic), httpStatus:result.httpStatus,
          logContext:{stage:"read_dictionary_release", expected_size:entry.size_bytes, actual_size:result.actualSize,
            expected_sha256:entry.sha256}};
      if (!result.ok) return {...result, dataType:"dictionary",
        logContext:{stage:"fetch_dictionary_release", expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
      verified = await verifiedBytes(result.value, entry, "dictionary");
    }
    if (!verified.ok) return {...verified, path};
    const valid = validateReleaseJson(verified.value, path, entry.path.split("/")[0]);
    if (!valid.ok) return valid;
    signal?.throwIfAborted();
    if (stagedUrl && !fromStage) await initialStage.cache.put(stagedUrl, new Response(verified.value));
    files.set(entry.path, verified.value);
    report();
  }
  return ok(files);
}

async function checkReplacementDictionary(failure, active, signal, onProgress) {
  if (![404, 410].includes(failure.httpStatus)) return failure;
  const unavailable = {...failure, kind:"fixed_dictionary_unavailable",
    diagnostic:"fixed_dictionary_unavailable", dictionaryVersion:active.dictionary_version};
  const checked = await checkDictionaryRelease(signal);
  if (!checked.ok) return {...unavailable,
    error:"使用中の辞書は配布を終了しており、最新の辞書目録も確認できませんでした。",
    candidateDiagnostic:checked.diagnostic ?? checked.kind, candidatePath:checked.path};
  const version = checked.value.manifest.dictionary_version;
  if (version <= active.dictionary_version) return {...unavailable,
    error:"使用中の辞書は再取得できません。更新候補となる新しい辞書が公開されていません。",
    candidateDiagnostic:"newer_dictionary_unavailable", candidateVersion:version};
  const acquired = await acquireReleaseFiles(checked.value, signal, onProgress);
  if (!acquired.ok) return {...unavailable,
    error:"使用中の辞書は再取得できません。新しい辞書の配布データも検証できませんでした。",
    candidateDiagnostic:acquired.diagnostic ?? acquired.kind, candidatePath:acquired.path,
    candidateVersion:version};
  return {...unavailable,
    error:`使用中の辞書は再取得できません。新しい辞書（Version ${version}）の配布ファイルを検証しました。`,
    candidateVersion:version, candidateDiagnostic:"candidate_files_verified"};
}

export async function repairSavedDictionaryRelease({signal, onProgress = () => {}} = {}) {
  const selected = selectedClientBuild();
  const readActive = async () => {
    if (selected) {
      const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
      if (selectedClientBuild() !== selected || pending || preparing || dictionaryJournal ||
          active?.id !== selected.id || active?.manifestHash !== selected.manifestHash ||
          active?.active_revision !== selected.active_revision ||
          active?.dictionary?.generation_id !== selected.dictionary?.generation_id ||
          active?.dictionary?.manifest_sha256 !== selected.dictionary?.manifest_sha256)
        throw Object.assign(new Error("使用中の素材辞書が変更されました。"),
          {supportCode:"ASSET_DICTIONARY_REPAIR_FAILED", reason:"dictionary_generation_changed"});
      const record = assetPolicy("dictionaryGeneration", JSON.stringify(active.dictionary));
      if (!record.ok) throw new Error(record.error);
      return record.value;
    }
    try { return await readActiveRecord(await opfsDirectory(["assets", "dict"])); }
    catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  };
  const active = await readActive();
  if (!active?.dictionary_version) return null;
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const prefix = `dictionaries/${active.dictionary_version}/`;
  const parts = [...GENERATIONS_PATH, String(active.generation_id)];
  const savedManifest = await readOpfsFileIfPresent([...parts, manifestName]);
  const localBytes = savedManifest && savedManifest.size <= limit.value && await savedManifest.arrayBuffer();
  const bytes = localBytes && await digest(localBytes) === active.manifest_sha256 ? ok(localBytes)
    : await fetchFile(prefix + manifestName, limit.value, signal);
  if (!bytes.ok) return checkReplacementDictionary(bytes, active, signal, onProgress);
  const hash = await digest(bytes.value);
  signal?.throwIfAborted();
  if (hash !== active.manifest_sha256)
    return manifestHashConflict("保存した辞書世代と固定目録の内容が異なります。", prefix + manifestName,
      active.manifest_sha256, hash, active.dictionary_version);
  const parsed = validateReleaseJson(bytes.value, prefix + manifestName);
  if (!parsed.ok) return parsed;
  if (parsed.value.dictionary_version !== active.dictionary_version || parsed.value.source_commit_sha !== active.commit_sha)
    return {...fail("保存した辞書世代と固定目録の識別情報が異なります。"), diagnostic:"dictionary_identity_conflict"};
  const release = {manifest:parsed.value, prefix, hash, bytes:bytes.value};
  const acquired = await acquireReleaseFiles(release, signal, onProgress, parts);
  if (!acquired.ok) return checkReplacementDictionary(acquired, active, signal, onProgress);
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await requireSettledAssetOperations();
    const current = await readActive();
    if (current?.generation_id !== active.generation_id || current.manifest_sha256 !== hash ||
        current.active_revision !== active.active_revision)
      return {...fail("修復中に使用中の辞書が変わりました。"), diagnostic:"dictionary_generation_changed"};
    for (const entry of release.manifest.files) {
      const [extension, name] = entry.path.split("/");
      signal?.throwIfAborted();
      const location = [...parts, extension];
      const existing = await readOpfsFileIfPresent([...location, name]);
      if (existing && (await verifiedBytes(existing, entry, "dictionary")).ok) continue;
      const saved = await boundary(async () => {
        const directory = await opfsDirectory(location, true);
        await writeFile(directory, name, acquired.value.get(entry.path), () => signal?.throwIfAborted());
        return verifiedBytes(await readDirectoryFile(directory, name), entry, "dictionary");
      });
      signal?.throwIfAborted();
      const checked = saved.ok ? saved.value : saved;
      if (!checked.ok) return {...checked, exception:checked.exception, path:prefix + entry.path,
        logContext:{...checked.logContext, stage:saved.ok ? "verify_dictionary_repair" : "write_dictionary_repair",
          expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
    }
    signal?.throwIfAborted();
    const existingManifest = await readOpfsFileIfPresent([...parts, manifestName]);
    if (existingManifest?.size !== release.bytes.byteLength || await digest(await existingManifest.arrayBuffer()) !== hash) {
      const root = await opfsDirectory(parts);
      await writeFile(root, manifestName, release.bytes, () => signal?.throwIfAborted());
      if (await digest(await (await readDirectoryFile(root, manifestName)).arrayBuffer()) !== hash)
        return {...fail("保存した辞書目録の読戻しに失敗しました。"), diagnostic:"dictionary_manifest_readback_failed"};
    }
    signal?.throwIfAborted();
    if (selected) await syncDictionaryPointer(current);
    return ok(null);
  });
}

export async function stageDictionaryRelease(release, {
  signal, onProgress = () => {}, locked = false, expectedActive = null, initialScope, initialGenerationId,
} = {}) {
  const changed = () => ({...fail("使用中の配布世代が変更されました。"),
    kind:"deferred", diagnostic:"dictionary_generation_changed"});
  if (expectedActive && !await isActiveBuildWritable(expectedActive)) return changed();
  const {manifest} = release;
  const savedRelease = generation => ok({generation, version:manifest.dictionary_version,
    schema:manifest.dictionary_schema_version, sourceCommit:manifest.source_commit_sha, hash:release.hash});
  const pinnedGeneration = initialScope && Number.isSafeInteger(initialGenerationId) && initialGenerationId > 0
    ? initialGenerationId : null;
  if (pinnedGeneration !== null) {
    const read = () => readInitialDictionaryGeneration(pinnedGeneration, release, signal);
    const generation = locked ? await read() : await withLocks(ASSET_STORAGE_WRITE_LOCKS, read);
    if (generation) {
      onProgress("保存済みの素材辞書を検証済み", manifest.files.length, manifest.files.length);
      return savedRelease(generation);
    }
  }
  // Even a damaged candidate can supply individual files that match the pinned release.
  const generationId = pinnedGeneration ?? selectedClientBuild()?.dictionary?.generation_id;
  const localParts = Number.isSafeInteger(generationId) && generationId > 0
    ? [...GENERATIONS_PATH, String(generationId)] : null;
  let initialStage;
  if (initialScope) {
    const cache = await caches.open(initialCacheName(release.hash));
    signal?.throwIfAborted();
    await cache.put(new URL(release.prefix + manifestName, initialScope), new Response(release.bytes));
    initialStage = {cache, scope:initialScope};
  }
  const acquired = await acquireReleaseFiles(release, signal, onProgress, localParts, initialStage);
  if (!acquired.ok) return acquired;
  const files = acquired.value;
  const runtimeDigests = manifest.files.filter(({path}) => !extraExtensions.has(path.split("/")[0]))
    .map(({path, sha256}) => ({path, sha256}));
  const save = async () => {
    signal?.throwIfAborted();
    if (expectedActive && !await isActiveBuildWritable(expectedActive)) return changed();
    const generation = await prepareVersionedDictionary({
      validationLevel:"digest_verified",
      digestListText:JSON.stringify({files:runtimeDigests}),
      signal,
      readSource:path => files.get(path.slice("assets/dict/".length)),
    });
    const parts = [...GENERATIONS_PATH, String(generation.generationId)];
    const root = await opfsDirectory(parts);
    for (const entry of manifest.files) {
      signal?.throwIfAborted();
      const [extension, name] = entry.path.split("/");
      if (!extraExtensions.has(extension)) continue;
      const directory = await opfsDirectory([...parts, extension], true);
      await writeFile(directory, name, files.get(entry.path));
      const checked = await verifiedBytes(await readDirectoryFile(directory, name), entry, "dictionary");
      if (!checked.ok) return checked;
    }
    signal?.throwIfAborted();
    await writeFile(root, manifestName, release.bytes);
    if (await digest(await (await readDirectoryFile(root, manifestName)).arrayBuffer()) !== release.hash)
      return fail("保存した辞書目録の読戻しに失敗しました。");
    return savedRelease(generation);
  };
  return locked ? save() : withLocks(ASSET_STORAGE_WRITE_LOCKS, save);
}

async function readInitialDictionaryGeneration(generationId, release, signal) {
  signal?.throwIfAborted();
  const parts = [...GENERATIONS_PATH, String(generationId)];
  const manifest = await readMatchingInitialManifest(generationId, release.hash, release.bytes.byteLength, signal);
  if (!manifest || manifest.byteLength !== release.bytes.byteLength) return null;
  const files = {};
  for (const entry of release.manifest.files) {
    signal?.throwIfAborted();
    const verified = await readMatchingDictionary(parts, entry);
    const extension = entry.path.split("/")[0];
    if (!verified || !validateReleaseJson(verified.value, entry.path, extension).ok) return null;
    if (!extraExtensions.has(extension)) files[extension] = {sha256:entry.sha256, sizeBytes:entry.size_bytes};
  }
  signal?.throwIfAborted();
  return {generationId, validationLevel:"digest_verified", files};
}
