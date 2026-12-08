import {opfsDirectory} from "../shared/io.js";
import {allocateLocalId} from "./offline-store.js";
import {assetHash, writeAssetBlob, writeAssetSource} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, pendingImportBatches,
  prepareDirectImportBatch, readDirectRecoveryItems, storeBatchRepair,
  transitionPlannedImportBatch} from "./asset-import-batches.js";
import {trackDestinationWrites, verifyBatchWriterStopped} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";
import {importPayloadPath, readImportPayload, removeCommittedPayload,
  restoreImportPayload, verifiedPayloadHandle} from "./asset-import-payloads.js";
import {backupPrevious, exists, readDestination, removeEmptyBackupDirectory, revertPath,
  verifyPrevious, verifyRetainedPath} from "./asset-direct-placement-files.js";
import {checkRecoveryDictionary, recoverCommittedRepairs, restoreMissingCommittedPath} from "./asset-direct-placement-repair.js";

export {prepareProvidedAssetRepair} from "./asset-direct-placement-repair.js";

function requireRecovery(cause, operationId = null) {
  const message = operationId === null ? "直接配置の耐久記録を確認してください。"
    : `素材操作 ${operationId} の復旧が必要です。 ${cause.message}`;
  return Object.assign(new Error(message, {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
    reason: cause.reason,
  });
}

async function placeOne(target, plan, signal) {
  const {file} = target;
  const created = [];
  let sha256 = target.item.content_sha256;
  let formatVerified = false;
  try {
    for (const entry of plan.entries) {
      const path = entry.destination_path;
      signal.throwIfAborted();
      if (!entry.write_required) {
        await verifyRetainedPath(path, file.size, sha256, signal);
        continue;
      }
      const parts = path.slice(2).split("/");
      const name = parts.pop();
      const directory = await opfsDirectory(parts, true);
      if (entry.previous_existed) await verifyPrevious(entry, signal);
      else if (await exists(directory, name))
        throw Object.assign(new Error("配置先が計画後に変更されました。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      created.push(entry);
      if (plan.native_move && await moveReadyPayload(target.item, entry, directory, name, signal)) continue;
      const handle = await directory.getFileHandle(name, {create: true});
      const written = await writeAssetSource(handle, file, signal);
      if (sha256 !== null && sha256 !== written)
        throw Object.assign(new Error("素材の内容が記録と一致しません。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      sha256 = written;
      const saved = await handle.getFile();
      if (saved.size !== file.size || await assetHash(saved, signal) !== sha256)
        throw new Error("配置した素材の読戻し検証に失敗しました。");
      if (!formatVerified) {
        await validateImportFormat(saved, file.name.split(".").at(-1));
        formatVerified = true;
      }
    }
    signal.throwIfAborted();
    return {result: created.some(entry => entry.previous_existed) ? "overwritten" :
      created.length ? "new_saved" : "identical", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      for (const entry of created) {
        if (plan.native_move) await ensureMovePayload(target.item, entry);
        await revertPath(entry);
      }
    } catch (restoreError) {
      if (restoreError.ioStopUnconfirmed) throw restoreError;
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE")
      return {result: null, stopped: error};
    return {result: "failed", reason: error.supportCode ?? "ASSET_IMPORT_FAILED", error};
  }
}

async function inspectMovePayload(item) {
  try {
    return {payload:await verifiedPayloadHandle(item), missing:false};
  } catch (error) {
    if (error.name === "NotFoundError") return {missing:true};
    if (error.supportCode === "ASSET_PAYLOAD_INVALID") return {missing:false};
    throw error;
  }
}

async function verifiedMoveDestination(item, entry) {
  const destination = await readDestination(entry.destination_path);
  if (!destination) return {exists:false};
  const file = await destination.handle.getFile();
  const valid = file.size === item.size_bytes && await assetHash(file) === item.content_sha256;
  return {exists:true, file:valid ? file : null};
}

async function ensureMovePayload(item, entry) {
  if ((await inspectMovePayload(item)).payload) return;
  const {file} = await verifiedMoveDestination(item, entry);
  if (!file) throw new Error("移動前後のどちらからも配置待ちの素材を復元できません。");
  await validateImportFormat(file, item.original_filename.split(".").at(-1));
  await restoreImportPayload(item, file);
}

async function moveReadyPayload(item, entry, directory, name, signal) {
  const {handle, file} = await verifiedPayloadHandle(item);
  if (typeof handle.move !== "function") return false;
  await validateImportFormat(file, item.original_filename.split(".").at(-1));
  signal.throwIfAborted();
  let moveError;
  try {
    await handle.move(directory, name);
  } catch (error) {
    moveError = error;
  }
  const source = await inspectMovePayload(item);
  const destination = await verifiedMoveDestination(item, entry);
  if (moveError?.name === "QuotaExceededError") throw moveError;
  if (source.missing && destination.file) {
    await validateImportFormat(destination.file, item.original_filename.split(".").at(-1));
    return true;
  }
  if (source.payload) {
    if (destination.exists) await revertPath(entry);
    return false;
  }
  throw new Error("移動元と保存先の状態を確認できません。", {cause:moveError});
}

// The Controller holds the owner and I/O locks for the entire batch.
export async function placeDirectImportBatch({job, generationId, targets, signal, requireDictionary}) {
  signal.throwIfAborted();
  await requireDictionary(generationId, targets);
  const managed = await managedAssetPathKeys();
  if (targets.some(target => target.paths.some(path => isManagedAssetPath(managed, path)) ||
      target.file.name !== target.item.original_filename || target.file.size !== target.item.size_bytes))
    throw new Error("直接配置の対象が計画と一致しません。");
  const changedPaths = [];
  const nativeMoves = new Set();
  for (const {paths, retainedPaths = [], replacements = [], item} of targets) {
    for (const path of paths) {
      if (retainedPaths.includes(path)) await verifyRetainedPath(path, item.size_bytes, item.content_sha256, signal);
      else {
        const replacement = replacements.find(([destination]) => destination === path);
        if (replacement) await verifyRetainedPath(path, replacement[2], replacement[1], signal);
        else if (await readDestination(path)) throw new Error("配置先に既存の素材があります。");
        changedPaths.push(path);
      }
    }
    if (item.state === "ready" && paths.length === 1 && !retainedPaths.length && !replacements.length &&
        typeof (await verifiedPayloadHandle(item)).handle.move === "function") nativeMoves.add(item.import_id);
  }
  const operationId = await allocateLocalId("operation_id");
  let batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, paths, retainedPaths, replacements, approvedAt, group}) =>
      ({importId: item.import_id, paths, retainedPaths, replacements, size: item.size_bytes, approvedAt, group,
        payloadHash: item.state === "ready" ? item.content_sha256 : null, nativeMove:nativeMoves.has(item.import_id)})),
  });
  const outcomes = [];
  let stopped;
  try {
    const backups = batch.items.flatMap(item => item.entries.filter(entry => entry.backup_path !== null));
    const write = async () => {
      if (batch.phase === "planned") {
        for (const entry of backups) await backupPrevious(entry, signal);
        batch = await transitionPlannedImportBatch(batch);
      }
      for (const [index, target] of targets.entries()) {
        const outcome = stopped || signal.aborted ? {result: null} : await placeOne(target, batch.items[index], signal);
        stopped ??= outcome.stopped;
        outcomes.push({...outcome, importId: target.item.import_id});
      }
    };
    if (changedPaths.length) await trackDestinationWrites(operationId,
      [...changedPaths, ...backups.map(entry => entry.backup_path), ...[...nativeMoves].map(importPayloadPath)], write, job);
    else await write();
    await requireDictionary(generationId, targets);
    const committed = await commitDirectImportBatch(operationId, batch.attempt_id, outcomes);
    await cleanPlacement(committed, targets.map(target => target.item));
    await finishDirectImportBatch(committed);
    return {outcomes, stopped};
  } catch (error) {
    if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
    throw requireRecovery(error);
  }
}

async function cleanPlacement(batch, items) {
  const placed = batch.items.flatMap((plan, index) =>
    plan.mode === "payload" && ["new_saved", "overwritten", "identical"].includes(plan.result_on_commit) ? [items[index]] : []);
  const entries = batch.items.flatMap(item => item.entries);
  const backups = entries.filter(entry => entry.backup_path).map(entry => ({entry,
    evidence:entry.backup_path.replace("/asset_ops/", "/asset_repair/").replace("/backup/", "/backup-evidence/")}));
  if (!placed.length && !backups.length) return;
  const paths = [...entries.map(entry => entry.destination_path), ...backups.flatMap(({entry, evidence}) => [entry.backup_path, evidence]),
    ...placed.map(item => importPayloadPath(item.import_id))];
  await trackDestinationWrites(batch.operation_id, paths, async () => {
    for (const item of placed) await removeCommittedPayload(item);
    const backupParents = new Set();
    for (const {entry, evidence} of backups) {
      const path = entry.backup_path;
      const backup = await readDestination(path);
      if (backup) {
        const file = await backup.handle.getFile();
        const sha256 = await assetHash(file);
        if (sha256 !== entry.previous_sha256) {
          const archived = await readDestination(evidence);
          if (archived) await verifyRetainedPath(evidence, file.size, sha256);
          else await restoreMissingCommittedPath(evidence, {source:file, size:file.size, sha256});
        }
        await backup.directory.removeEntry(backup.name);
      }
      backupParents.add(path.slice(2, path.lastIndexOf("/")));
    }
    // OPFS retains empty directories. An orphaned operation directory would
    // be treated as an interrupted file-journal operation on the next startup.
    for (const path of backupParents) {
      const parts = path.split("/");
      await removeEmptyBackupDirectory(parts);
      await removeEmptyBackupDirectory(parts.slice(0, -1));
    }
    if (backups.length)
      await removeEmptyBackupDirectory(["cache", "temp", "asset_ops", String(batch.operation_id)]);
  }, batch);
}

// Called during startup only, with both asset locks held.
export async function recoverDirectImportBatches(sceneAssets) {
  for (let batch of await pendingImportBatches()) {
    try {
      const items = await readDirectRecoveryItems(batch);
      const written = batch.items.flatMap(item => item.entries.filter(entry => entry.write_required));
      const paths = written.map(entry => entry.destination_path);
      const native = new Map(batch.items.flatMap((plan, index) =>
        plan.native_move ? [[plan.entries[0].destination_path, items[index]]] : []));
      const nativePayloads = [...native.values()].map(item => importPayloadPath(item.import_id));
      await checkRecoveryDictionary(sceneAssets, batch, items);
      const destinations = new Map();
      for (const path of paths) {
        const destination = await readDestination(path);
        if (destination) destinations.set(path, destination);
      }
      const mutated = [];
      for (const entry of written) {
        const file = await destinations.get(entry.destination_path)?.handle.getFile();
        if (await assetHash(file) !== entry.previous_sha256) mutated.push(entry);
      }
      if (batch.phase === "planned" && mutated.length)
        throw new Error("準備前の素材配置先が変わりました。");
      if (mutated.length || items.some(item => ["new_saved", "overwritten"].includes(item.result)))
        await verifyBatchWriterStopped(batch, [...paths, ...nativePayloads]);
      if (batch.phase === "committed") {
        await recoverCommittedRepairs(batch, items, [...paths, ...nativePayloads]);
        await cleanPlacement(batch, items);
        await finishDirectImportBatch(batch, items);
      } else if (batch.phase === "prepared" || batch.phase === "planned") {
        for (const [index, plan] of batch.items.entries()) {
          if (plan.mode === "payload" && (!plan.native_move ||
              !mutated.some(entry => entry.destination_path === plan.entries[0].destination_path)))
            await readImportPayload(items[index]);
          for (const entry of plan.entries)
            if (!entry.write_required) await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
        }
        if (mutated.length) {
          const scopes = new Map(batch.items.flatMap(item => item.entries.map(entry => [entry, item.entries])));
          await trackDestinationWrites(batch.operation_id,
            [...paths, ...nativePayloads, ...written.map(entry => entry.backup_path).filter(Boolean)], async () => {
            for (const entry of mutated) {
              const source = native.get(entry.destination_path);
              if (source) await ensureMovePayload(source, entry);
              await revertPath(entry, scopes.get(entry));
            }
          }, batch);
        }
        if (batch.phase === "planned") batch = await transitionPlannedImportBatch(batch);
        const committed = await commitDirectImportBatch(batch.operation_id, batch.attempt_id,
          items.map(item => ({importId: item.import_id, result: null})));
        await cleanPlacement(committed, items);
        await finishDirectImportBatch(committed);
      } else {
        throw new Error("未対応の素材配置段階です。");
      }
    } catch (error) {
      if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
      throw requireRecovery(error, batch.operation_id);
    }
  }
}
