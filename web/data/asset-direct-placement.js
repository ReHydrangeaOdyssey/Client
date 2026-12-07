import {opfsDirectory} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {allocateLocalId} from "./offline-store.js";
import {assetHash, writeAssetSource} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, pendingImportBatches,
  prepareDirectImportBatch, readDirectRecoveryItems} from "./asset-import-batches.js";
import {trackDestinationWrites, verifyBatchWriterStopped} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";
import {importPayloadPath, readImportPayload, removeCommittedPayload} from "./asset-import-payloads.js";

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

async function readDestination(path) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  try {
    const directory = await opfsDirectory(parts);
    const handle = await directory.getFileHandle(name);
    return {directory, name, handle};
  } catch (error) {
    if (error.name === "NotFoundError") return null;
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
    const sha256 = await writeAssetSource(handle, file, signal);
    if (target.item.content_sha256 !== null && target.item.content_sha256 !== sha256)
      throw Object.assign(new Error("再選択した素材の内容が記録と一致しません。"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const saved = await handle.getFile();
    if (saved.size !== file.size || await assetHash(saved, signal) !== sha256)
      throw new Error("直接配置した素材の読戻し検証に失敗しました。");
    await validateImportFormat(saved, file.name.split(".").at(-1));
    signal.throwIfAborted();
    return {result: "new_saved", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      if (handle && await exists(directory, name)) await directory.removeEntry(name);
      if (await exists(directory, name)) throw new Error("未確定の素材が残っています。");
    } catch (restoreError) {
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE")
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
  for (const target of targets) {
    if (await readDestination(target.path)) throw new Error("直接配置先に既存の素材があります。");
  }
  const operationId = await allocateLocalId("operation_id");
  const batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, path, approvedAt}) =>
      ({importId: item.import_id, path, size: item.size_bytes, approvedAt,
        payloadHash: item.state === "ready" ? item.content_sha256 : null})),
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
    await clearPlacedPayloads(committed, targets.map(target => target.item));
    await finishDirectImportBatch(committed);
    return {outcomes, stopped};
  } catch (error) {
    if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
    throw requireRecovery(error);
  }
}

async function clearPlacedPayloads(batch, items) {
  const placed = batch.items.flatMap((plan, index) =>
    plan.mode === "payload" && plan.result_on_commit === "new_saved" ? [items[index]] : []);
  if (!placed.length) return;
  const paths = [...batch.items.map(item => item.entries[0].destination_path),
    ...placed.map(item => importPayloadPath(item.import_id))];
  await trackDestinationWrites(batch.operation_id, paths, async () => {
    for (const item of placed) await removeCommittedPayload(item);
  }, batch);
}

async function checkRecoveryDictionary(sceneAssets, batch, items, paths) {
  const indexes = new Map();
  const managed = await managedAssetPathKeys();
  try {
    for (const [index, item] of items.entries()) {
      const extension = item.original_filename.split(".").at(-1).toLowerCase();
      if (!indexes.has(extension)) {
        const dictionary = await sceneAssets.importDictionary(extension);
        if (dictionary?.generationId !== batch.dictionary_generation_id)
          throw new Error("直接配置時の辞書世代を確認できません。");
        indexes.set(extension, new (rustCore().AssetImportIndex)(dictionary.text, extension));
      }
      const match = JSON.parse(indexes.get(extension).preflight(JSON.stringify([item.original_filename, item.size_bytes])));
      const path = paths[index];
      if (!match.ok || match.value.status !== "matched" ||
          "./assets/" + match.value.paths[0] !== path || isManagedAssetPath(managed, path))
        throw new Error("直接配置の保存先を辞書で確認できません。");
    }
  } finally {
    for (const index of indexes.values()) index.free();
  }
}

// Called during startup only, with both asset locks held.
export async function recoverDirectImportBatches(sceneAssets) {
  for (const batch of await pendingImportBatches()) {
    try {
      const items = await readDirectRecoveryItems(batch);
      const paths = batch.items.map(item => item.entries[0].destination_path);
      await checkRecoveryDictionary(sceneAssets, batch, items, paths);
      const destinations = [];
      for (const path of paths) destinations.push(await readDestination(path));
      if (destinations.some(Boolean) || items.some(item => item.result === "new_saved"))
        await verifyBatchWriterStopped(batch, paths);
      if (batch.phase === "committed") {
        for (const [index, item] of items.entries()) {
          if (item.result !== "new_saved") {
            if (destinations[index]) throw new Error("確定対象外の保存先に素材が残っています。");
            continue;
          }
          const file = await destinations[index]?.handle.getFile();
          if (file?.size !== item.size_bytes || await assetHash(file) !== item.content_sha256)
            throw new Error("確定済みの素材が配置記録と一致しません。");
          await validateImportFormat(file, item.original_filename.split(".").at(-1));
        }
        await clearPlacedPayloads(batch, items);
        await finishDirectImportBatch(batch);
      } else if (batch.phase === "prepared") {
        for (const [index, plan] of batch.items.entries()) {
          if (plan.mode === "payload") await readImportPayload(items[index]);
        }
        if (destinations.some(Boolean)) {
          await trackDestinationWrites(batch.operation_id, paths, async () => {
            for (const destination of destinations) {
              if (destination) await destination.directory.removeEntry(destination.name);
            }
            for (const path of paths) if (await readDestination(path)) throw new Error("未確定の素材が残っています。");
          }, batch);
        }
        const committed = await commitDirectImportBatch(batch.operation_id, batch.attempt_id,
          items.map(item => ({importId: item.import_id, result: null})));
        await finishDirectImportBatch(committed);
      } else {
        throw new Error("未対応の素材配置段階です。");
      }
    } catch (error) {
      if (error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
      throw requireRecovery(error);
    }
  }
}
