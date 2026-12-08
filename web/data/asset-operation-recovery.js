import {assetPolicy, digest, opfsDirectory, writeFile} from "../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, deletionPolicy, offlineTransaction, withLocks} from "./offline-store.js";
import {validateImportFormat} from "./asset-import-format.js";
import {assetHash as contentHash, writeAssetBlob} from "./asset-blob.js";
import {rustCore} from "../shared/rust-core.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";
import {beginAssetWriterRecovery, trackDestinationWrites, verifyAssetWriterStopped} from "./asset-writer-state.js";
import {pendingImportBatches, readDirectRecoveryItems} from "./asset-import-batches.js";
import {placeDirectImportBatch, prepareProvidedAssetRepair, recoverDirectImportBatches} from "./asset-direct-placement.js";
import {forgetAssetVerification, recordAssetVerification} from "./asset-verification.js";
import {pauseInterruptedImportJobs} from "./asset-import-records.js";
import {staticUpdateJournalKey, activeCacheName} from "./distribution-cache-names.js";

const OPERATION_ROOT = ["cache", "temp", "asset_ops"];
const JOURNAL = "journal.json";

function recoveryRequired(error) {
  return Object.assign(error, {supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED"});
}

async function readFile(path) {
  const parts = path.slice(2).split("/");
  try {
    const parent = await opfsDirectory(parts.slice(0, -1));
    return await (await parent.getFileHandle(parts.at(-1))).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function assetPreferences() {
  const file = await readFile("./config.cnf");
  const result = assetPolicy("localAssetPreferences", file ? await file.text() : "");
  return result.ok ? result.value : {};
}

export function saveAssetPreference(name, value) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await requireSettledAssetOperations();
    const previous = await readFile("./config.cnf");
    const parsed = assetPolicy("localAssetPreferences", previous ? await previous.text() : "");
    if (!parsed.ok) throw new Error(parsed.error);
    const updated = {...parsed.value, [name]: value};
    const text = Object.entries(updated).map(([key, enabled]) => `${key}: ${enabled}\n`).join("");
    const checked = assetPolicy("localAssetPreferences", text);
    if (!checked.ok || checked.value[name] !== value) throw new Error("Invalid asset setting");
    await writeFile(await opfsDirectory([]), "config.cnf", text);
    const saved = await readFile("./config.cnf");
    if (!saved || await saved.text() !== text) throw new Error("Asset settings readback failed");
  });
}

async function verifyDestinations(journal, committed) {
  for (const entry of journal.entries) {
    const file = await readFile(entry.destination_path);
    const expected = committed ? entry.new_sha256 : entry.previous_sha256;
    if ((committed && file?.size !== entry.new_size_bytes) || await contentHash(file) !== expected)
      throw new Error(`素材の読戻し検証に失敗しました: ${entry.destination_path}`);
  }
}

async function rollback(journal, directory) {
  const restorations = [];
  for (const entry of journal.entries) {
    const current = await readFile(entry.destination_path);
    const currentHash = await contentHash(current);
    if (currentHash === entry.previous_sha256) continue;
    // An interrupted first write can leave an empty destination handle.
    const interruptedCreate = !entry.previous_existed && current?.size === 0;
    if (current && !interruptedCreate && (current.size !== entry.new_size_bytes || currentHash !== entry.new_sha256))
      throw new Error(`操作外で変更された素材を保護しました: ${entry.destination_path}`);

    const backup = entry.previous_existed ? await readFile(entry.backup_path) : null;
    if (entry.previous_existed && await contentHash(backup) !== entry.previous_sha256)
      throw new Error(`復元用の素材が欠落または破損しています: ${entry.destination_path}`);
    restorations.push({path: entry.destination_path, backup});
  }
  await writeFile(directory, JOURNAL, JSON.stringify({...journal, phase: "restoring"}));
  for (const {path, backup} of restorations) {
    const parts = path.slice(2).split("/");
    const parent = await opfsDirectory(parts.slice(0, -1), backup !== null);
    if (backup) await writeAssetBlob(parent, parts.at(-1), backup);
    else await parent.removeEntry(parts.at(-1));
  }
  await verifyDestinations(journal, false);
}

async function readOperationJournal(name, directory) {
  if (directory.kind !== "directory") throw new Error("素材操作の保存形式が不正です。");
  const id = Number(name);
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== name)
    throw new Error("素材操作のディレクトリ名が不正です: " + name);
  const file = await (await directory.getFileHandle(JOURNAL)).getFile();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("素材操作の記録が上限を超えています。");
  const text = new TextDecoder("utf-8", {fatal: true}).decode(await file.arrayBuffer());
  const checked = assetPolicy("assetOperationJournal", text, id);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

async function recoverOperation(root, name, directory) {
  const journal = await readOperationJournal(name, directory);
  if (journal.phase === "committed" || journal.phase === "prepared") {
    await verifyDestinations(journal, journal.phase === "committed");
  } else {
    await rollback(journal, directory);
  }
  if (journal.phase === "committed") await applyCommittedVerification(journal);
  await root.removeEntry(name, {recursive: true});
}

function applyCommittedVerification(journal) {
  if (journal.verification) return recordAssetVerification(journal.verification, journal.entries);
  return forgetAssetVerification(journal.entries.filter(entry => entry.new_sha256 !== entry.previous_sha256)
    .map(entry => entry.destination_path));
}

function verificationMetadata(importId, filename, generationId, group) {
  return {import_id: importId, original_filename: filename, dictionary_generation_id: generationId,
    candidate_group_sha256: group ?? null, approved_at: Date.now()};
}

async function operationRoot() {
  try {
    return await opfsDirectory(OPERATION_ROOT);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

async function recoverUnderWriterLock(sceneAssets = null) {
  const root = await operationRoot();
  await beginAssetWriterRecovery();
  await verifyAssetWriterStopped();
  if (sceneAssets) await recoverDirectImportBatches(sceneAssets);
  else await requireSettledImportBatches();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    try {
      await verifyAssetWriterStopped(null, Number(name));
      await recoverOperation(root, name, directory);
    } catch (error) {
      if (error.reason === "writer_stop_unconfirmed") throw error;
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error}));
    }
  }
}

async function requireSettledImportBatches(path = null) {
  try {
    const batches = await pendingImportBatches();
    if (batches.some(batch => path === null ||
        batch.items.some(item => item.entries.some(entry => entry.destination_path === path))))
      throw new Error("未処理の素材配置バッチがあります。");
  } catch (error) {
    throw recoveryRequired(error);
  }
}

async function requireSettledDictionaryReplacement(path) {
  if (!globalThis.caches || !globalThis.location?.href) return;
  try {
    const control = await caches.open(activeCacheName);
    const response = await control.match(new URL(staticUpdateJournalKey, location.href));
    if (!response) return;
    const journal = await response.json();
    if (journal.stage === "committed" || !journal.dictionary) return;
    if (path === null || (journal.dictionary.obsolete ?? []).some(entry =>
      entry.path === path || entry.relocation?.targets?.includes(path)))
      throw new Error("素材辞書の切り替えを復元する必要があります。");
  } catch (error) {
    throw recoveryRequired(error);
  }
}

// The caller holds the shared or exclusive data writer lock.
export async function requireSettledAssetOperations(path = null) {
  await verifyAssetWriterStopped(path);
  await requireSettledImportBatches(path);
  await requireSettledDictionaryReplacement(path);
  const root = await operationRoot();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    let journal;
    try {
      journal = await readOperationJournal(name, directory);
    } catch (error) {
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error}));
    }
    if (path === null || journal.entries.some(entry => entry.destination_path === path)) {
      const detail = path === null ? "" : `: ${path}`;
      throw recoveryRequired(new Error(`素材操作 ${name} の復元が必要です（recovery_required）${detail}`));
    }
  }
}

export function recoverAssetOperations(sceneAssets = null) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await recoverUnderWriterLock(sceneAssets);
    await pauseInterruptedImportJobs();
    let staging;
    try {
      staging = await opfsDirectory(["cache", "temp", "user_import"]);
    } catch (error) {
      if (error.name === "NotFoundError") return;
      throw error;
    }
    for await (const [name, entry] of staging.entries()) {
      if (entry.kind === "file" && /^(?:source|zip)-[1-9][0-9]*$/.test(name))
        await staging.removeEntry(name);
    }
  });
}

export function repairCommittedImportedAsset(sceneAssets, file, confirmReplace) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    await requireSettledDictionaryReplacement(null);
    await prepareProvidedAssetRepair(sceneAssets, file, confirmReplace);
    await recoverUnderWriterLock(sceneAssets);
    await pauseInterruptedImportJobs();
  });
}

export function repairCommittedImportedAssets(sceneAssets, sources, confirmReplace, {signal} = {}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    await requireSettledDictionaryReplacement(null);
    const sizes = new Set();
    for (const batch of await pendingImportBatches()) {
      if (batch.phase !== "committed") continue;
      for (const item of await readDirectRecoveryItems(batch)) sizes.add(item.size_bytes);
    }
    let unresolved;
    for (const source of sources) {
      signal?.throwIfAborted();
      if (!sizes.has(source.size)) continue;
      const prepared = await source.useFile(file => prepareProvidedAssetRepair(sceneAssets, file, confirmReplace, true));
      if (!prepared) continue;
      try {
        await recoverUnderWriterLock(sceneAssets);
        await pauseInterruptedImportJobs();
        return;
      } catch (error) {
        if (!["committed_missing", "committed_hash_mismatch"].includes(error.reason)) throw error;
        unresolved = error;
      }
    }
    if (unresolved) throw unresolved;
    throw new Error("選んだ素材に、サイズ・SHA-256が一致する復元対象がありません。");
  });
}

async function prepareEntries(paths, operationId, file, approvedHashes, signal) {
  const sha256 = await contentHash(file, signal);
  const entries = [];
  const previousFiles = [];
  for (const path of paths) {
    const previous = await readFile(path);
    const previousHash = await contentHash(previous, signal);
    if (previous && previousHash !== sha256 && approvedHashes.get(path) !== previousHash)
      throw new Error(`既存素材の上書き確認が必要です: ${path}`);
    entries.push({
      destination_path: path, new_sha256: sha256, new_size_bytes: file.size,
      previous_existed: previous !== null,
      backup_path: previous ? `./cache/temp/asset_ops/${operationId}/backup/${entries.length}` : null,
      previous_sha256: previousHash,
    });
    previousFiles.push(previous);
  }
  return {entries, previousFiles};
}

async function importReceipt(paths, generationId, hash, group) {
  const previous = [];
  for (const path of paths) {
    const file = await readFile(path);
    previous.push([path, await contentHash(file), file?.size ?? null]);
  }
  return {generationId, hash, paths, group, previous};
}

function requireUserAssetDestinations(paths, managed) {
  const collision = paths.find(path => isManagedAssetPath(managed, path));
  if (collision) throw Object.assign(new Error("配布データの保存先には素材を追加できません。 " + collision),
    {supportCode:"ASSET_IMPORT_MANAGED_PATH"});
}

function confirmedImport(receipt, confirmed) {
  if (JSON.stringify(receipt) !== JSON.stringify(confirmed))
    throw new Error("確認後に辞書・取り込み元または保存先が変更されました。再度確認してください。");
  return new Map(receipt.previous);
}

async function replaceImportedAsset(paths, file, approvedHashes, verification, signal) {
  const operationId = await allocateLocalId("operation_id");
  const {entries, previousFiles} = await prepareEntries(paths, operationId, file, approvedHashes, signal);
  signal?.throwIfAborted();
  const journal = {schema_version: 2, operation_id: operationId, kind: "multi_path_import",
    phase: "prepared", entries, verification};
  const changed = entries.filter(entry => entry.new_sha256 !== entry.previous_sha256);
  if (changed.length === 0) {
    await applyCommittedVerification(journal);
    return operationId;
  }
  const root = await opfsDirectory(OPERATION_ROOT, true);
  const name = String(operationId);
  const directory = await root.getDirectoryHandle(name, {create: true});
  const persist = async phase => {
    const text = JSON.stringify({...journal, phase});
    const checked = assetPolicy("assetOperationJournal", text, operationId);
    if (!checked.ok) throw new Error(checked.error);
    await writeFile(directory, JOURNAL, text);
    const saved = await (await directory.getFileHandle(JOURNAL)).getFile();
    if (await saved.text() !== text) throw new Error("Asset journal readback failed");
  };
  let prepared = false;
  try {
    await persist("prepared");
    prepared = true;
    let backup;
    for (const [index, previous] of previousFiles.entries()) {
      const entry = entries[index];
      if (!previous || entry.previous_sha256 === entry.new_sha256) continue;
      backup ??= await directory.getDirectoryHandle("backup", {create: true});
      await writeAssetBlob(backup, String(index), previous, signal);
      if (await contentHash(await readFile(entry.backup_path), signal) !== entry.previous_sha256)
        throw new Error(`旧素材の退避検証に失敗しました: ${entry.destination_path}`);
    }
    // Both callers provide an OPFS snapshot held under the writer lock.
    // Recovery restores from Backup or removes a new destination without reading this snapshot.
    await persist("staged");
    signal?.throwIfAborted();
    // After the first destination write, complete installation or rollback as a unit.
    await trackDestinationWrites(operationId, changed.map(entry => entry.destination_path), async () => {
      for (const entry of changed) {
        const parts = entry.destination_path.slice(2).split("/");
        await writeAssetBlob(await opfsDirectory(parts.slice(0, -1), true), parts.at(-1), file);
      }
    });
    await persist("installed");
    await verifyDestinations(journal, true);
    await persist("committed");
    await applyCommittedVerification(journal);
  } catch (error) {
    if (error.reason === "writer_stop_unconfirmed" || error.ioStopUnconfirmed)
      throw recoveryRequired(error);
    try {
      if (prepared) await recoverOperation(root, name, directory);
      else await root.removeEntry(name, {recursive: true});
    } catch (recoveryError) {
      throw recoveryRequired(new AggregateError([error, recoveryError],
        `素材操作 ${name} の復元が必要です（recovery_required）: ${recoveryError.message}`));
    }
    throw error;
  }
  await root.removeEntry(name, {recursive: true});
  return operationId;
}

async function readAssignmentText() {
  const assignments = await readFile("./cache/unknown_resource/assignments.json");
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || (assignments && assignments.size > limit.value))
    throw new Error("素材の保留記録がサイズ上限を超えています。");
  return assignments
    ? new TextDecoder("utf-8", {fatal: true}).decode(await assignments.arrayBuffer())
    : '{"schema_version":2,"items":{}}';
}

export async function listPendingAssets() {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    const checked = assetPolicy("assetAssignments", await readAssignmentText());
    if (!checked.ok) throw new Error(checked.error);
    const items = [];
    for (const [id, record] of Object.entries(checked.value.items)) {
      let issue = null;
      if (!record.current_path.startsWith(`cache/unknown_resource/${id}/`)) {
        issue = "保留領域の保存先を確認できません。";
      } else {
        const stored = await readFile("./" + record.current_path);
        if (!stored) issue = "保留したファイルが見つかりません。";
        else if (await contentHash(stored) !== record.content_sha256)
          issue = "保留したファイルの SHA-256 が一致しません。";
      }
      items.push({id, name: record.original_filename, category: record.category,
        targetId: record.target_id, status: issue ? "invalid" : record.dictionary_status, issue});
    }
    return items;
  });
}

export async function resolvePendingAsset({
  sceneAssets, id, deletionGeneration, group = null, confirmed = null,
}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    const text = await readAssignmentText();
    const assignments = assetPolicy("assetAssignments", text);
    if (!assignments.ok) throw new Error(assignments.error);
    const record = assignments.value.items[String(id)];
    if (!record || record.dictionary_status === "invalid"
        || !record.current_path.startsWith(`cache/unknown_resource/${id}/`))
      throw new Error("保留素材の保存先を確認できません。");
    const source = await readFile("./" + record.current_path);
    if (!source || await contentHash(source) !== record.content_sha256)
      throw new Error("保留素材が欠落しているか、内容が記録と一致しません。");
    const extension = record.original_filename.split(".").at(-1);
    const dictionary = await sceneAssets.importDictionary(extension);
    if (!dictionary) return {status: "unmatched"};
    const match = assetPolicy("dictionaryImportPlan", dictionary.text,
      record.original_filename, source.size, record.content_sha256, group);
    if (!match.ok) throw new Error(match.error);
    if (match.value.status !== "matched") return match.value;

    const destinations = assetPolicy("assetOperationDestinations", match.value.paths.map(path => "./assets/" + path));
    if (!destinations.ok) throw new Error(destinations.error);
    requireUserAssetDestinations(destinations.value, await managedAssetPathKeys());
    const receipt = {...await importReceipt(destinations.value, dictionary.generationId, record.content_sha256, group), size: source.size};
    if (!confirmed) return {status: "matched_pending_confirmation", receipt};
    const approvedHashes = confirmedImport(receipt, confirmed);
    if (receipt.previous.some(([, hash]) => hash !== null && hash !== receipt.hash)
        && !(await assetPreferences()).allow_user_asset_override)
      return {status: "override_disabled"};

    const updated = assetPolicy("removeAssetAssignment", text, id);
    if (!updated.ok) throw new Error(updated.error);
    await validateImportFormat(source, extension);
    const verification = verificationMetadata(id, record.original_filename, dictionary.generationId, match.value.group);
    await replaceImportedAsset(receipt.paths, source, approvedHashes, verification);
    const directory = await opfsDirectory(["cache", "unknown_resource"]);
    const next = JSON.stringify(updated.value);
    await writeFile(directory, "assignments.json", next);
    if (await readAssignmentText() !== next) throw new Error("保留記録の更新を確認できませんでした。");
    const parts = record.current_path.split("/");
    const parent = await opfsDirectory(parts.slice(0, -1));
    await parent.removeEntry(parts.at(-1));
    return {status: "dictionary_matched"};
  });
}

async function savePendingAsset(file, name, hash, pending, signal) {
  const importId = await allocateLocalId("import_id");
  const directory = await opfsDirectory(["cache", "unknown_resource"], true);
  const text = await readAssignmentText();
  const updated = assetPolicy("addAssetAssignment", text, importId, {
    original_filename: name, content_sha256: hash,
    current_path: `cache/unknown_resource/${importId}/source`,
    category: pending.category, target_id: pending.targetId,
    dictionary_status: "unmatched", assigned_path: "", created_at: Date.now(),
  });
  if (!updated.ok) throw new Error(updated.error);
  const next = new TextEncoder().encode(JSON.stringify(updated.value));
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || next.byteLength > limit.value) throw new Error("素材の保留記録がサイズ上限を超えています。");
  const id = String(importId);
  const target = await directory.getDirectoryHandle(id, {create: true});
  try {
    await writeAssetBlob(target, "source", file, signal);
    const saved = await (await target.getFileHandle("source")).getFile();
    if (saved.size !== file.size || await contentHash(saved, signal) !== hash)
      throw new Error("保留素材の読戻し検証に失敗しました。");
    await writeFile(target, "assignments-next.json", next);
    const record = await (await target.getFileHandle("assignments-next.json")).getFile();
    if (record.size !== next.byteLength || await contentHash(record) !== await digest(next))
      throw new Error("素材の保留記録の読戻し検証に失敗しました。");
    await target.removeEntry("assignments-next.json");
    signal?.throwIfAborted();
    await writeFile(directory, "assignments.json", next);
  } catch (error) {
    try {
      await directory.removeEntry(id, {recursive: true});
    } catch (cleanupError) {
      throw recoveryRequired(new AggregateError([error, cleanupError], error.message));
    }
    throw error;
  }
  return {status: "unmatched_saved", importId};
}

export async function importSelectedAsset({sceneAssets, file, deletionGeneration, selection = null, pending = null, confirmed = null}) {
  if (!file.size)
    throw Object.assign(new Error("空の素材は保存できません。"), {supportCode: "ASSET_IMPORT_EMPTY_FILE"});
  const extension = file.name.split(".").at(-1);
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    return importUnderWriterLock({sceneAssets, file, extension, selection, pending, confirmed});
  });
}

export async function withAssetImportJob(sceneAssets, deletionGeneration, signal, run, hashAsset = contentHash) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    signal.throwIfAborted();
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    const generation = await sceneAssets.assetImportDictionaryGeneration();
    const managed = await managedAssetPathKeys();
    const allowOverwrite = (await assetPreferences()).allow_user_asset_override === true;
    const indexes = new Map();
    const readDictionary = async extension => {
      const key = extension.toLowerCase();
      if (!indexes.has(key)) {
        const dictionary = await sceneAssets.importDictionary(key);
        if ((dictionary?.generationId ?? null) !== generation)
          throw Object.assign(new Error("Asset dictionary generation changed"),
            {supportCode: "ASSET_IMPORT_DICTIONARY_CHANGED"});
        indexes.set(key, dictionary && {
          generationId: dictionary.generationId,
          index: new (rustCore().AssetImportIndex)(dictionary.text, key),
        });
      }
      return indexes.get(key);
    };
    const importFile = options => {
      signal.throwIfAborted();
      const extension = options.file.name.split(".").at(-1);
      return importUnderWriterLock({...options, sceneAssets, extension, generation, signal, allowOverwrite, readDictionary, managed});
    };
    const plan = async (file, group = null) => {
      signal.throwIfAborted();
      const dictionary = await readDictionary(file.name.split(".").at(-1));
      const hash = await hashAsset(file, signal);
      const result = dictionaryPlan(dictionary, file, hash, group);
      if (!result.ok) throw new Error(result.error);
      if (result.value.status === "matched")
        requireUserAssetDestinations(result.value.paths.map(path => "./assets/" + path), managed);
      return {...result.value, generationId: generation, hash};
    };
    const preflight = async (name, size) => {
      signal.throwIfAborted();
      const dictionary = await readDictionary(name.split(".").at(-1));
      if (!dictionary) return null;
      const result = JSON.parse(dictionary.index.preflight(JSON.stringify([name, size])));
      if (!result.ok) throw new Error(result.error);
      if (result.value.status !== "matched") return null;
      const paths = result.value.paths.map(path => "./assets/" + path);
      requireUserAssetDestinations(paths, managed);
      if (await readFile(paths[0])) return null;
      return {...result.value, generationId: generation, name, size};
    };
    const readyPlan = async (item, group = null) => {
      signal.throwIfAborted();
      const dictionary = await readDictionary(item.original_filename.split(".").at(-1));
      if (!dictionary) return null;
      const match = JSON.parse(dictionary.index.plan(JSON.stringify([
        item.original_filename, item.size_bytes, item.content_sha256, group,
      ])));
      if (!match.ok) throw new Error(match.error);
      if (match.value.status === "selection_required") return match.value;
      if (match.value.status !== "matched") return null;
      const paths = match.value.paths.map(path => "./assets/" + path);
      requireUserAssetDestinations(paths, managed);
      const retainedPaths = [];
      const replacements = [];
      for (const path of paths) {
        const file = await readFile(path);
        if (!file) continue;
        const sha256 = await contentHash(file, signal);
        if (file.size === item.size_bytes && sha256 === item.content_sha256) retainedPaths.push(path);
        else replacements.push([path, sha256, file.size]);
      }
      if (replacements.length && !allowOverwrite) return null;
      return {...match.value, retainedPaths, replacements};
    };
    const direct = (job, targets) => placeDirectImportBatch({
      job, targets, generationId: generation, signal,
      async requireDictionary(expected, entries) {
        if (expected !== await sceneAssets.assetImportDictionaryGeneration())
          throw Object.assign(new Error("Asset dictionary generation changed"),
            {supportCode: "ASSET_IMPORT_DICTIONARY_CHANGED"});
        for (const {file, item, paths, group} of entries) {
          const dictionary = await readDictionary(file.name.split(".").at(-1));
          const match = item.state === "ready"
            ? dictionary && JSON.parse(dictionary.index.plan(JSON.stringify([file.name, file.size, item.content_sha256, group])))
            : dictionary && JSON.parse(dictionary.index.preflight(JSON.stringify([file.name, file.size])));
          if (!match?.ok || match.value.status !== "matched" || (match.value.group ?? null) !== group ||
              match.value.paths.length !== paths.length || paths.some(path => !match.value.paths.includes(path.slice(9))))
            throw new Error("直接配置先を素材辞書で再確認できません。");
        }
      },
    });
    try {
      return await run(importFile, plan, preflight, direct, readyPlan);
    } finally {
      for (const dictionary of indexes.values()) dictionary?.index.free();
    }
  });
}

function dictionaryPlan(dictionary, file, hash, group) {
  return dictionary?.index
    ? JSON.parse(dictionary.index.plan(JSON.stringify([file.name, file.size, hash, group])))
    : assetPolicy("dictionaryImportPlan", dictionary?.text ?? "{}", file.name, file.size, hash, group);
}

async function importUnderWriterLock({sceneAssets, file, extension, selection = null, pending = null,
  confirmed = null, generation, signal, allowOverwrite, plannedHash, onSaving = () => {},
  readDictionary = ext => sceneAssets.importDictionary(ext), managed}) {
  const root = await opfsDirectory(["cache", "temp", "user_import"], true);
  const name = `source-${await allocateLocalId("operation_id")}`;
  try {
    const {handle, hash} = await writeAssetBlob(root, name, file, signal);
    if (plannedHash !== undefined && plannedHash !== hash)
      throw Object.assign(new Error("The source contents changed after planning"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const snapshot = await handle.getFile();
    if (snapshot.size !== file.size || await contentHash(snapshot, signal) !== hash)
      throw Object.assign(new Error("取り込み元のファイルが変更されました。"), {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const dictionary = await readDictionary(extension);
    const generationId = dictionary?.generationId ?? null;
    if (generation !== undefined && (generation !== generationId ||
        generation !== await sceneAssets.assetImportDictionaryGeneration()))
      throw Object.assign(new Error("Asset dictionary generation changed"), {supportCode: "ASSET_IMPORT_DICTIONARY_CHANGED"});
    signal?.throwIfAborted();
    if (selection && (selection.generationId !== generationId || selection.hash !== hash))
      throw Object.assign(new Error("候補表示後に辞書または素材が変更されました。ファイルを再選択してください。"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const match = dictionaryPlan(dictionary, file, hash, selection?.group ?? null);
    if (!match.ok) throw new Error(match.error);
    if (pending) {
      if (pending.generationId !== generationId || pending.hash !== hash
          || !["unmatched", "selection_required"].includes(match.value.status))
        throw new Error("保留の確認後に辞書または素材が変更されました。");
      await validateImportFormat(snapshot, extension);
      signal?.throwIfAborted();
      onSaving();
      return savePendingAsset(snapshot, file.name, hash, pending, signal);
    }
    if (match.value.status !== "matched")
      return {...match.value, generationId, hash};
    const paths = assetPolicy("assetOperationDestinations", match.value.paths.map(path => "./assets/" + path));
    if (!paths.ok) throw new Error(paths.error);
    requireUserAssetDestinations(paths.value, managed ?? await managedAssetPathKeys());
    await validateImportFormat(snapshot, extension);
    const receipt = {...await importReceipt(paths.value, generationId, hash, selection?.group ?? null), size: snapshot.size};
    const replaces = receipt.previous.some(([, previous]) => previous !== null && previous !== hash);
    if (!confirmed && replaces && allowOverwrite === false) return {status: "override_disabled"};
    if (!confirmed && replaces)
      return {status: "overwrite_confirmation_required", receipt};
    if (receipt.previous.every(([, previous]) => previous === hash)) {
      const verification = verificationMetadata(await allocateLocalId("import_id"), file.name, generationId, match.value.group);
      await recordAssetVerification(verification, paths.value.map(destination_path =>
        ({destination_path, new_sha256: hash, new_size_bytes: snapshot.size})));
      return {status: "unchanged"};
    }
    const approvedHashes = confirmed ? confirmedImport(receipt, confirmed) : new Map();
    if (replaces && !(allowOverwrite ?? (await assetPreferences()).allow_user_asset_override))
      return {status: "override_disabled"};
    signal?.throwIfAborted();
    onSaving();
    const verification = verificationMetadata(await allocateLocalId("import_id"), file.name, generationId, match.value.group);
    await replaceImportedAsset(paths.value, snapshot, approvedHashes, verification, signal);
    return {status: replaces ? "replaced" : "dictionary_matched", receipt};
  } finally {
    try { await root.removeEntry(name); }
    catch (error) { if (error.name !== "NotFoundError") throw error; }
  }
}
