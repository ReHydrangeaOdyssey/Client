import {opfsDirectory} from "../shared/io.js";
import {allocateLocalId} from "./offline-store.js";
import {assetHash, writeAssetHandle} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, prepareDirectImportBatch} from "./asset-import-batches.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";

function requireRecovery(cause) {
  return Object.assign(new Error("直接配置の耐久記録を確認してください。", {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
  });
}

async function exists(directory, name) {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error.name === "NotFoundError") return false;
    throw error;
  }
}

async function placeOne(target, signal) {
  const {path, file} = target;
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  const directory = await opfsDirectory(parts, true);
  if (await exists(directory, name)) return {result: null};
  let handle;
  try {
    signal.throwIfAborted();
    handle = await directory.getFileHandle(name, {create: true});
    const sha256 = await writeAssetHandle(handle, file, signal);
    const saved = await handle.getFile();
    if (saved.size !== file.size || await assetHash(saved, signal) !== sha256)
      throw new Error("直接配置した素材の読戻し検証に失敗しました。");
    await validateImportFormat(saved, file.name.split(".").at(-1));
    signal.throwIfAborted();
    return {result: "new_saved", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      if (handle) await directory.removeEntry(name);
      if (await exists(directory, name)) throw new Error("未確定の素材が残っています。");
    } catch (restoreError) {
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError")
      return {result: null, stopped: error};
    return {result: "failed", reason: error.supportCode ?? "ASSET_IMPORT_FAILED", error};
  }
}

// The Controller holds the owner and I/O locks for the entire batch.
export async function placeDirectImportBatch({job, generationId, targets, signal, requireDictionary}) {
  signal.throwIfAborted();
  await requireDictionary(generationId, targets);
  const managed = await managedAssetPathKeys();
  if (targets.some(target => isManagedAssetPath(managed, target.path) ||
      target.file.name !== target.item.original_filename || target.file.size !== target.item.size_bytes))
    throw new Error("直接配置の対象が計画と一致しません。");
  const operationId = await allocateLocalId("operation_id");
  const batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, path, approvedAt}) =>
      ({importId: item.import_id, path, size: item.size_bytes, approvedAt})),
  });
  const outcomes = [];
  let stopped;
  try {
    await trackDestinationWrites(operationId, targets.map(target => target.path), async () => {
      for (const target of targets) {
        const outcome = stopped || signal.aborted ? {result: null} : await placeOne(target, signal);
        stopped ??= outcome.stopped;
        outcomes.push({...outcome, importId: target.item.import_id});
      }
    }, job);
    await requireDictionary(generationId, targets);
    const committed = await commitDirectImportBatch(operationId, batch.attempt_id, outcomes);
    await finishDirectImportBatch(committed);
    return {outcomes, stopped};
  } catch (error) {
    if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
    throw requireRecovery(error);
  }
}
