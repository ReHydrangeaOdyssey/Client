import {CHARACTER_FALLBACK} from "./asset-source.js";
import {corruptData, invalidPublishedData, missingData} from "./data-validation.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {boundary, digest, fail, fetchBytes, assetPolicy, ok, opfsDirectory, readBoundedBody} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {writeAssetBlob} from "./asset-blob.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "./asset-writer-state.js";
import {questBlocksDataSwitch} from "../quest/quest-storage.js";
import {assetPreferences, requireSettledAssetOperations} from "./asset-operation-recovery.js";
import {ACTIVE_DICTIONARY_PATH, activeDictionaryMatchesManifest, applyDictionaryObsoleteFiles, dictionaryObsoletePaths,
  planStaticDictionaryReplacement, switchStaticDictionary} from "./dictionary-staging.js";

const separatelyVerifiedFallbackPath = CHARACTER_FALLBACK.slice(2);
const staticPrefix = "reorsg-static-";
const stagingPrefix = "reorsg-staging-";
const staticActivationLock = "reorsg-static-activation";
const revisionPattern = /^[a-f0-9]{64}$/;
let rejectedCandidate;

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

async function waitForWorker(signal) {
  if (!signal) return navigator.serviceWorker.ready;
  signal.throwIfAborted();
  let abort;
  try {
    await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
    })]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function verifiedBytes(body, entry, kind) {
  if (body.size !== entry.size_bytes) return corruptData(kind, entry.path, "size_mismatch");
  const bytes = await body.arrayBuffer();
  if (await digest(bytes) !== entry.sha256) return corruptData(kind, entry.path, "hash_mismatch");
  return ok(bytes);
}

async function staticInventory(cache, version, baseUrl) {
  const response = await cache.match(new URL("./static_manifest.json", baseUrl));
  if (!response) throw new Error("対象の起動用配布目録が見つかりません。");
  const bytes = await response.arrayBuffer();
  if (await digest(bytes) !== version) throw new Error("起動用配布目録の照合に失敗しました。");
  const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  const identity = assetPolicy("staticManifestV2", text);
  if (!identity.ok) throw new Error(identity.error);
  const files = JSON.parse(text).files.map(entry => ({...entry, path:entry.path.slice(2)}));
  const plan = assetPolicy("manifest", JSON.stringify({version, files}));
  if (!plan.ok || plan.value.invalid_path) throw new Error("安全に配置できない起動ファイルがあります。");
  return {files:new Map(files.map((entry, index) => [entry.path, {...entry, ...plan.value.files[index]}])), bytes};
}

async function staticFile(parts) {
  try {
    const directory = await opfsDirectory(parts.slice(0, -1));
    return await (await directory.getFileHandle(parts.at(-1))).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

async function cacheFile(cache, entry, baseUrl) {
  if (!entry) throw new Error("必須の起動ファイルが配布目録にありません。");
  const response = await cache.match(new URL("./" + entry.path, baseUrl));
  if (!response) throw new Error("起動ファイルがありません: " + entry.path);
  const result = await verifiedBytes(await response.blob(), entry, "static");
  if (!result.ok) throw new Error("起動ファイルの照合に失敗しました: " + entry.path);
  return result.value;
}

async function staticChanges(previous, current) {
  const created = [];
  const replaced = [];
  for (const entry of current.values()) {
    const file = await staticFile(entry.parts);
    if (!file) {
      created.push(entry.path);
      continue;
    }
    const old = previous.get(entry.path);
    if (!old || !(await verifiedBytes(file, old, "static")).ok)
      throw new Error("起動ファイルの保存先を安全に更新できません: " + entry.path);
    if (entry.sha256 !== old.sha256 || entry.size_bytes !== old.size_bytes) replaced.push(entry.path);
  }
  return {created, replaced};
}

async function restoreStaticFiles(journal, previous, current, previousCache, baseUrl) {
  if (!Array.isArray(journal.created) || !Array.isArray(journal.replaced))
    throw new Error("起動データの復元記録が不正です。");
  const changed = [...journal.created, ...journal.replaced];
  if (changed.length !== new Set(changed).size || changed.some(path => !current.has(path)) ||
      journal.replaced.some(path => !previous.has(path))) throw new Error("起動データの復元対象が不正です。");
  const restore = [];
  const remove = [];
  for (const path of changed) {
    const entry = current.get(path);
    const file = await staticFile(entry.parts);
    if (journal.replaced.includes(path)) {
      const old = previous.get(path);
      if (file && (await verifiedBytes(file, old, "static")).ok) continue;
      if (!file || !(await verifiedBytes(file, entry, "static")).ok) throw new Error("起動ファイルを復元できません: " + path);
      await cacheFile(previousCache, old, baseUrl);
      restore.push(old);
    } else if (file) {
      if (file.size !== 0 && !(await verifiedBytes(file, entry, "static")).ok)
        throw new Error("起動ファイルを復元できません: " + path);
      remove.push(entry);
    }
  }
  if (!restore.length && !remove.length) return;
  const id = await allocateLocalId("operation_id");
  await trackDestinationWrites(id, [...restore, ...remove].map(entry => "./" + entry.parts.join("/")), async () => {
    for (const entry of restore) {
      const saved = await storeStaticFile(entry.parts, await cacheFile(previousCache, entry, baseUrl), entry, "static");
      if (!saved.ok) throw new Error(saved.error);
    }
    for (const entry of remove) {
      const directory = await opfsDirectory(entry.parts.slice(0, -1));
      await directory.removeEntry(entry.parts.at(-1));
    }
  });
}

async function recoverStaticRevision(control, baseUrl) {
  const journalUrl = new URL("./static-update-journal", baseUrl);
  const record = await control.match(journalUrl);
  const journal = record ? await record.json() : null;
  if (!journal?.replacement || journal.stage === "committed") return;
  // The worker holds the same lock until its active cache pointer write settles.
  return navigator.locks.request(staticActivationLock, {mode:"exclusive"}, async () => {
    const pending = await control.match(journalUrl);
    const current = pending ? await pending.json() : null;
    if (current?.replacement && current.stage !== "committed")
      await recoverStaticReplacement(control, baseUrl, journalUrl, current);
  });
}

async function recoverStaticReplacement(control, baseUrl, journalUrl, journal) {
  await verifyAssetWriterStopped();
  const active = await control.match(new URL("./active", baseUrl));
  const name = active ? await active.text() : null;
  const version = journal.manifest_sha256;
  if (!revisionPattern.test(version) || !journal.base_active_revision?.startsWith(staticPrefix))
    throw new Error("起動データの復元記録が不正です。");
  if (name !== staticPrefix + version) {
    if (name !== journal.base_active_revision) throw new Error("使用中の起動データが変更されました。");
    const previousCache = await caches.open(name);
    const previous = await staticInventory(previousCache, name.slice(staticPrefix.length), baseUrl);
    const next = await staticInventory(await caches.open(staticPrefix + version), version, baseUrl);
    await restoreStaticFiles(journal.replacement, previous.files, next.files, previousCache, baseUrl);
    if (journal.dictionary) {
      const paths = await dictionaryObsoletePaths(journal.dictionary, journal.operation_id);
      await trackDestinationWrites(await allocateLocalId("operation_id"), [ACTIVE_DICTIONARY_PATH, ...paths], async () => {
        await applyDictionaryObsoleteFiles(journal.dictionary, journal.operation_id, "restore");
        await switchStaticDictionary(journal.dictionary, false);
      });
    }
    await control.delete(journalUrl);
    return;
  }
  if (journal.dictionary) {
    await dictionaryObsoletePaths(journal.dictionary, journal.operation_id);
    await applyDictionaryObsoleteFiles(journal.dictionary, journal.operation_id, "verify");
    await switchStaticDictionary(journal.dictionary, true, true);
  }
  await control.put(journalUrl, Response.json({...journal, stage:"committed"}));
}

export async function activateStagedDistribution(version, clientBuildId, dictionaryCandidate = null) {
  const result = await boundary(() => withLocks([...ASSET_STORAGE_WRITE_LOCKS, "reorsg-quest-run"], async () => {
    if (await questBlocksDataSwitch()) return {...fail("クエストの再開データや未確認の報酬があるため、配布データの切り替えを保留しています。"), kind:"deferred"};
    return publishStagedDistribution(version, clientBuildId, dictionaryCandidate);
  }));
  return result.ok ? result.value : result;
}

async function planDistributionDictionary(staging, files, baseUrl, candidate) {
  const manifest = files.get("game_assets_manifest.json");
  if (!manifest) return ok(null);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const bytes = await cacheFile(staging, manifest, baseUrl);
  const metadata = JSON.parse(rustCore().validate_game_assets_manifest(decoder.decode(bytes)));
  if (!metadata.ok) return invalidPublishedData("game_assets", manifest.path, metadata.error);
  if (await activeDictionaryMatchesManifest(metadata.value.files)) return ok(null);
  if (candidate) {
    const sourceBytes = await cacheFile(staging, files.get("game_assets_source.json"), baseUrl);
    const source = assetPolicy("sourceText", decoder.decode(sourceBytes));
    if (!source.ok) return invalidPublishedData("game_assets", "game_assets_source.json", source.error);
    const preferences = await assetPreferences();
    const replacement = await planStaticDictionaryReplacement(candidate.generation, source.value, metadata.value.files,
      {...candidate, allowOverwrite:preferences.allow_user_asset_override === true});
    if (replacement?.confirmation) {
      const {path, original_name_key, candidates, evidence} = replacement.confirmation;
      return {...fail("保存済み素材の保存先が変わります。変更先を確認するまで修正版の適用を保留します。"),
        kind:"deferred", code:"ASSET_DICTIONARY_RELOCATION_REQUIRED", path,
        diagnostic:{dictionary_name:original_name_key, candidate_paths:candidates,
          verified_original_name:evidence?.original_filename ?? null,
          validated_paths:evidence?.plan.status === "matched"
            ? evidence.plan.paths.map(path => "./assets/" + path) : null}};
    }
    if (replacement) {
      const scene = await readVerifiedScene(staging, [...files.values()], baseUrl, "title");
      if (!scene.ok) return scene;
      if (replacement.obsolete.some(entry => entry.relocation))
        return ok({replacement, relocatedTitle:scene.value});
      const validated = await candidate.validateTitle(scene.value, replacement.next);
      return validated.ok ? ok({replacement}) : validated;
    }
  }
  return {...fail("修正版の素材辞書で保存済み素材の確認が必要です。"),
    kind:"deferred", code:"ASSET_DICTIONARY_REVISION_MISMATCH"};
}

async function publishStagedDistribution(version, clientBuildId, dictionaryCandidate) {
  if (!revisionPattern.test(version)) return fail("起動データの識別情報が不正です。");
  const baseUrl = location.href;
  const control = await caches.open("reorsg-active");
  await recoverStaticRevision(control, baseUrl);
  await requireSettledAssetOperations();
  const active = await control.match(new URL("./active", baseUrl));
  const oldName = active ? await active.text() : null;
  if (!oldName?.startsWith(staticPrefix)) return fail("使用中の起動データが見つかりません。");
  if (oldName === staticPrefix + version) return ok(null);
  const staging = await caches.open(stagingPrefix + version);
  const next = await staticInventory(staging, version, baseUrl);
  const html = await cacheFile(staging, next.files.get("index.html"), baseUrl);
  const document = new DOMParser().parseFromString(new TextDecoder("utf-8", {fatal:true}).decode(html), "text/html");
  if (document.querySelector('meta[name="client-build-id"]')?.content !== String(clientBuildId))
    return corruptData("manifest", "index.html", "client_build_id_mismatch");
  const dictionary = await planDistributionDictionary(staging, next.files, baseUrl, dictionaryCandidate);
  if (!dictionary.ok) return dictionary;
  const oldCache = await caches.open(oldName);
  const previous = await staticInventory(oldCache, oldName.slice(staticPrefix.length), baseUrl);
  const replacement = await staticChanges(previous.files, next.files);
  for (const path of replacement.replaced) await cacheFile(oldCache, previous.files.get(path), baseUrl);
  const cache = await caches.open(staticPrefix + version);
  for (const entry of next.files.values()) {
    const bytes = await cacheFile(staging, entry, baseUrl);
    await cache.put(new URL("./" + entry.path, baseUrl), new Response(bytes, {headers:{"Content-Type":entry.content_type}}));
  }
  await cache.put(new URL("./static_manifest.json", baseUrl), new Response(next.bytes, {
    headers:{"Content-Type":"application/json", "X-ReORSG-Manifest-SHA256":version},
  }));
  const operationId = await allocateLocalId("operation_id");
  const journalUrl = new URL("./static-update-journal", baseUrl);
  const journal = {operation_id:operationId, target_identity:{unit:"client", version}, base_active_revision:oldName,
    manifest_path:"static_manifest.json", manifest_sha256:version, replacement,
    ...(dictionary.value && {dictionary:dictionary.value.replacement})};
  const entries = [...replacement.created, ...replacement.replaced].map(path => next.files.get(path));
  const destinations = entries.map(entry => "./" + entry.parts.join("/"));
  if (journal.dictionary)
    destinations.push(ACTIVE_DICTIONARY_PATH, ...await dictionaryObsoletePaths(journal.dictionary, operationId, true));
  await control.put(journalUrl, Response.json({...journal, stage:"staging"}));
  let invalidTitle;
  try {
    await trackDestinationWrites(operationId, destinations, async () => {
      for (const entry of entries) {
        const saved = await storeStaticFile(entry.parts, await cacheFile(cache, entry, baseUrl), entry, "static");
        if (!saved.ok) throw new Error(saved.error);
      }
      if (journal.dictionary) {
        await applyDictionaryObsoleteFiles(journal.dictionary, operationId, "archive");
        if (dictionary.value.relocatedTitle) {
          const validated = await dictionaryCandidate.validateTitle(dictionary.value.relocatedTitle, journal.dictionary.next);
          if (!validated.ok) {
            invalidTitle = validated;
            throw new Error(validated.error);
          }
        }
        await switchStaticDictionary(journal.dictionary, true);
      }
    });
    await control.put(journalUrl, Response.json({...journal, stage:"verified"}));
    const worker = (await navigator.serviceWorker.ready).active;
    if (!worker) throw new Error("オフライン起動の更新を確定できませんでした。");
    const activated = await requestActivation(worker, version, operationId);
    if (activated === null) return fail("起動データの切り替え結果を確認できません。再起動時に確認します。");
    if (!activated) throw new Error("オフライン起動の更新を確定できませんでした。");
  } catch (error) {
    await recoverStaticRevision(control, baseUrl);
    if (invalidTitle) return invalidTitle;
    throw error;
  }
  await control.put(journalUrl, Response.json({...journal, stage:"committed"}));
  return ok(null);
}

async function requestActivation(worker, version, operationId) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const deadline = Date.now() + 10000;
    const timeout = setTimeout(() => { channel.port1.close(); resolve(null); }, 10000);
    channel.port1.onmessage = event => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data?.ok === true);
    };
    try {
      worker.postMessage({type:"activate", version, operationId, deadline, replacement:true}, [channel.port2]);
    } catch (error) {
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      reject(error);
    }
  });
}

export async function readVerifiedScene(cache, files, baseUrl, name) {
  const path = "assets/scene/" + name + ".json";
  const entry = files.find(file => file.path === path);
  if (!entry) return corruptData("scene", path, "unlisted_scene");
  const response = await cache.match(new URL("./" + path, baseUrl));
  if (!response) return missingData("scene", path, "missing_file");
  return verifiedBytes(await response.blob(), entry, "scene");
}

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
  const control = await caches.open("reorsg-active");
  await recoverStaticRevision(control, baseUrl);
  const activeUrl = new URL("./active", baseUrl);
  const active = await control.match(activeUrl);
  const activeName = active ? await active.text() : null;
  if (activeName === null) onInitial();
  if (activeName !== null && !/^reorsg-static-[a-f0-9]{64}$/.test(activeName))
    return corruptData("manifest", manifestPath, "invalid_active_reference");
  const reuseActive = activeName !== null && !networkOnly;
  let downloaded;
  let savedManifestHash;
  if (reuseActive) {
    const activeCache = await caches.open(activeName);
    const saved = await activeCache.match(manifestUrl);
    if (!saved) return missingData("manifest", manifestPath, "missing_cached_file");
    savedManifestHash = saved.headers.get("X-ReORSG-Manifest-SHA256");
    downloaded = await readBoundedBody(saved, limit.value);
  } else {
    downloaded = await fetchBytes(manifestPath, {networkOnly, limit: limit.value, signal});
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
  if (!reuseActive && rejectedCandidate?.manifestUrl === manifestUrl.href &&
      rejectedCandidate.manifestHash === manifestHash && rejectedCandidate.validateCandidate === validateCandidate)
    return rejectedCandidate.failure;
  const result = await boundary(async () => {
    if (!stageRevision && activeName !== null && activeName !== "reorsg-static-" + manifest.version)
      return fail("異なるVersionへの更新は未対応です。現在の保存データを保持しました。");
    const cache = await caches.open("reorsg-static-" + manifest.version);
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
        if (!current || await current.text() !== "reorsg-static-" + manifest.version)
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
        const parts = planned.value.files[index].parts;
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
    const journalUrl = new URL("./static-update-journal", baseUrl);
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
    const stagingName = "reorsg-staging-" + manifestHash;
    const stagingCache = reuseActive ? null : await caches.open(stagingName);
    const priorCache = stageRevision && activeName ? await caches.open(activeName) : null;
    const staged = new Map();
    const task = reuseActive ? "保存済み配布ファイルを検証中" : "配布ファイルを取得・検証中";
    const bytesTotal = manifest.files.reduce((sum, entry) => sum + entry.size_bytes, 0);
    let receivedBytes = 0;
    onProgress(task, 0, manifest.files.length);
    for (const entry of manifest.files) {
      signal?.throwIfAborted();
      const acquired = await (async () => {
      const url = new URL("./" + entry.path, baseUrl);
      let bytes;
      if (reuseActive) {
        const cached = await cache.match(url);
        if (!cached) return missingData("static", entry.path, "missing_cached_file");
        bytes = await verifiedBytes(await cached.blob(), entry, "static");
      } else {
        const cached = networkOnly && !stageRevision ? null : await stagingCache.match(url);
        if (cached) bytes = await verifiedBytes(await cached.blob(), entry, "static");
        if (!bytes?.ok && priorCache) {
          const previous = await priorCache.match(url);
          if (previous) bytes = await verifiedBytes(await previous.blob(), entry, "static");
          if (bytes?.ok) await stagingCache.put(url, new Response(bytes.value));
        }
        if (!bytes?.ok) {
          let currentBytes = 0;
          bytes = await fetchBytes(entry.path, {networkOnly, limit: entry.size_bytes, signal, onBytes: count => {
            currentBytes = count;
            onProgress(task, staged.size, manifest.files.length,
              {received: receivedBytes + currentBytes, total: bytesTotal});
          }});
          receivedBytes += currentBytes;
          signal?.throwIfAborted();
          if (bytes.diagnostic === "size_mismatch") return corruptData("static", entry.path, bytes.diagnostic);
          if (!bytes.ok) return bytes;
          if (bytes.value.byteLength !== entry.size_bytes || await digest(bytes.value) !== entry.sha256)
            return corruptData("static", entry.path, "size_or_hash_mismatch");
          await stagingCache.put(url, new Response(bytes.value));
        }
      }
      return bytes;
      })();
      if (!acquired.ok) {
        if (stageRevision || (!scenePaths.has(entry.path) && entry.required_for !== "optional")) return acquired;
        unavailable.set(entry.path, acquired);
        continue;
      }
      staged.set(entry.path, acquired.value);
      onProgress(task, staged.size, manifest.files.length);
    }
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
      await stagingCache.put(manifestUrl, new Response(downloaded.value, {
        headers: {"Content-Type": "application/json", "X-ReORSG-Manifest-SHA256":manifestHash},
      }));
      const sharedAssets = files.filter(entry => entry.path === CHARACTER_FALLBACK ||
        (entry.path.startsWith("./assets/scene/") && entry.path.endsWith(".json") &&
         entry.path !== "./assets/scene/scene_index.json"));
      return ok({version:manifestHash, clientBuildId:identity.value.client_build_id, sharedAssets});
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
      gameDataIdentity:identity.value.game_data, readScene, repairScene};
    if (reuseActive) {
      const record = await control.match(journalUrl);
      const pending = record ? await record.json().catch(() => null) : null;
      if (pending?.stage === "verified" &&
          Number.isSafeInteger(pending.operation_id) && pending.operation_id > 0 &&
          pending.target_identity?.unit === "client" &&
          pending.target_identity.version === manifest.version &&
          pending.manifest_sha256 === manifestHash) {
        for (const [index, entry] of manifest.files.entries()) {
          if (unavailable.has(entry.path) || entry.path === separatelyVerifiedFallbackPath) continue;
          const parts = planned.value.files[index].parts;
          const readback = await boundary(async () => {
            const parent = await opfsDirectory(parts.slice(0, -1));
            const handle = await parent.getFileHandle(parts.at(-1));
            return verifiedBytes(await handle.getFile(), entry, "static");
          });
          if (!readback.ok) return corruptData("static", entry.path, readback.error);
          if (!readback.value.ok) return readback.value;
        }
        await control.put(journalUrl, Response.json({...pending, stage: "committed"}));
      }
      return ok(distribution);
    }
    // No existing file is touched until every candidate byte sequence has been verified.
    // Once publication starts, finish its existing readback and activation boundary.
    const destinations = manifest.files.flatMap((entry, index) =>
      unavailable.has(entry.path) || entry.path === separatelyVerifiedFallbackPath
        ? [] : ["./" + planned.value.files[index].parts.join("/")]);
    onProgress("配布ファイルを保存中", 0, manifest.files.length);
    const written = await trackDestinationWrites(journal.operation_id, destinations, async () => {
      for (const [index, entry] of manifest.files.entries()) {
        if (unavailable.has(entry.path)) continue;
        let bytes = staged.get(entry.path);
        // The GameAssets loader validates the shared fallback before writing it to OPFS.
        if (entry.path !== separatelyVerifiedFallbackPath) {
          const parts = planned.value.files[index].parts;
          const saved = await storeStaticFile(parts, bytes, entry, "static");
          if (!saved.ok) return saved;
          bytes = saved.value;
        }
        const url = new URL("./" + entry.path, location.href);
        const type = planned.value.files[index].content_type;
        await cache.put(url, new Response(bytes, {headers: {"Content-Type": type}}));
        const cached = await cache.match(url);
        if (!cached) return missingData("static", entry.path, "missing_cached_file");
        const verified = await verifiedBytes(await cached.blob(), entry, "static");
        if (!verified.ok) return verified;
        onProgress("配布ファイルを保存中", index + 1, manifest.files.length);
      }
      return ok(null);
    });
    if (!written.ok) return written;
    // The completion marker is published only after the entire immutable set is verified.
    await cache.put(manifestUrl, new Response(downloaded.value, {
      headers: {"Content-Type": "application/json", "X-ReORSG-Manifest-SHA256": manifestHash},
    }));
    await recordStage("verified");
    const registration = await navigator.serviceWorker.register("./sw.js", {scope: "./"});
    await waitForWorker(signal);
    const worker = registration.active;
    if (!worker) return fail("オフライン起動を有効にできませんでした");
    const current = await control.match(activeUrl);
    if ((current ? await current.text() : null) !== activeName)
      return fail("保存済み配布の参照が変更されました。再試行してください。");
    const activated = await new Promise(resolve => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => resolve(false), 10000);
      channel.port1.onmessage = event => {
        clearTimeout(timeout);
        channel.port1.close();
        resolve(event.data?.ok === true);
      };
      worker.postMessage({type: "activate", version: manifest.version, operationId: journal.operation_id}, [channel.port2]);
    });
    if (!activated) return fail("オフライン保存の確定に失敗しました");
    await recordStage("committed");
    await caches.delete(stagingName);
    return ok(distribution);
  });
  return result.ok ? result.value : result;
}

async function storeStaticFile(parts, bytes, entry, kind) {
  const parent = await opfsDirectory(parts.slice(0, -1), true);
  const {handle} = await writeAssetBlob(parent, parts.at(-1), new Blob([bytes]), undefined, entry.sha256);
  return verifiedBytes(await handle.getFile(), entry, kind);
}
