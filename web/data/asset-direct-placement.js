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
  const {paths, file, retainedPaths = []} = target;
  const created = [];
  let sha256 = target.item.content_sha256;
  try {
    for (const path of paths) {
      signal.throwIfAborted();
      if (retainedPaths.includes(path)) {
        await verifyRetainedPath(path, file.size, sha256, signal);
        continue;
      }
      const parts = path.slice(2).split("/");
      const name = parts.pop();
      const directory = await opfsDirectory(parts, true);
      if (await exists(directory, name))
        throw Object.assign(new Error("配置先が計画後に変更されました。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      const handle = await directory.getFileHandle(name, {create: true});
      created.push({directory, name});
      const written = await writeAssetSource(handle, file, signal);
      if (sha256 !== null && sha256 !== written)
        throw Object.assign(new Error("素材の内容が記録と一致しません。"), {supportCode:"ASSET_IMPORT_SELECTION_CHANGED"});
      sha256 = written;
      const saved = await handle.getFile();
      if (saved.size !== file.size || await assetHash(saved, signal) !== sha256)
        throw new Error("配置した素材の読戻し検証に失敗しました。");
      await validateImportFormat(saved, file.name.split(".").at(-1));
    }
    signal.throwIfAborted();
    return {result: created.length ? "new_saved" : "identical", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      for (const {directory, name} of created) {
        if (await exists(directory, name)) await directory.removeEntry(name);
        if (await exists(directory, name)) throw new Error("未確定の素材が残っています。");
      }
    } catch (restoreError) {
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE")
      return {result: null, stopped: error};
    return {result: "failed", reason: error.supportCode ?? "ASSET_IMPORT_FAILED", error};
  }
}

async function verifyRetainedPath(path, size, sha256, signal) {
  const destination = await readDestination(path);
  const file = await destination?.handle.getFile();
  if (file?.size !== size || await assetHash(file, signal) !== sha256)
    throw new Error("既存素材が確認時の内容と一致しません。");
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
  for (const {paths, retainedPaths = [], item} of targets) {
    for (const path of paths) {
      if (retainedPaths.includes(path)) await verifyRetainedPath(path, item.size_bytes, item.content_sha256, signal);
      else {
        if (await readDestination(path)) throw new Error("配置先に既存の素材があります。");
        changedPaths.push(path);
      }
    }
  }
  const operationId = await allocateLocalId("operation_id");
  const batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, paths, retainedPaths, approvedAt, group}) =>
      ({importId: item.import_id, paths, retainedPaths, size: item.size_bytes, approvedAt, group,
        payloadHash: item.state === "ready" ? item.content_sha256 : null})),
  });
  const outcomes = [];
  let stopped;
  try {
    const write = async () => {
      for (const target of targets) {
        const outcome = stopped || signal.aborted ? {result: null} : await placeOne(target, signal);
        stopped ??= outcome.stopped;
        outcomes.push({...outcome, importId: target.item.import_id});
      }
    };
    if (changedPaths.length) await trackDestinationWrites(operationId, changedPaths, write, job);
    else await write();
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
    plan.mode === "payload" && ["new_saved", "identical"].includes(plan.result_on_commit) ? [items[index]] : []);
  if (!placed.length) return;
  const paths = [...batch.items.flatMap(item => item.entries.map(entry => entry.destination_path)),
    ...placed.map(item => importPayloadPath(item.import_id))];
  await trackDestinationWrites(batch.operation_id, paths, async () => {
    for (const item of placed) await removeCommittedPayload(item);
  }, batch);
}

async function checkRecoveryDictionary(sceneAssets, batch, items) {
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
      const plan = batch.items[index];
      const paths = plan.entries.map(entry => entry.destination_path);
      const lookup = indexes.get(extension);
      const match = plan.mode === "direct"
        ? JSON.parse(lookup.preflight(JSON.stringify([item.original_filename, item.size_bytes])))
        : JSON.parse(lookup.plan(JSON.stringify([item.original_filename, item.size_bytes,
          plan.entries[0].new_sha256, plan.candidate_group_sha256])));
      const allowed = match.ok && match.value.status === "matched" && match.value.paths.length === paths.length &&
        (match.value.group ?? null) === plan.candidate_group_sha256;
      if (!allowed || paths.some(path => !match.value.paths.includes(path.slice(9)) || isManagedAssetPath(managed, path)))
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
      const paths = batch.items.flatMap(item => item.entries.filter(entry => entry.write_required).map(entry => entry.destination_path));
      await checkRecoveryDictionary(sceneAssets, batch, items);
      const destinations = new Map();
      for (const path of paths) {
        const destination = await readDestination(path);
        if (destination) destinations.set(path, destination);
      }
      if (destinations.size || items.some(item => item.result === "new_saved"))
        await verifyBatchWriterStopped(batch, paths);
      if (batch.phase === "committed") {
        for (const [index, item] of items.entries()) {
          for (const entry of batch.items[index].entries) {
            if (!entry.write_required) {
              await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
              continue;
            }
            const destination = destinations.get(entry.destination_path);
            if (item.result !== "new_saved") {
              if (destination) throw new Error("確定対象外の保存先に素材が残っています。");
              continue;
            }
            const file = await destination?.handle.getFile();
            if (file?.size !== item.size_bytes || await assetHash(file) !== item.content_sha256)
              throw new Error("確定済みの素材が配置記録と一致しません。");
            await validateImportFormat(file, item.original_filename.split(".").at(-1));
          }
        }
        await clearPlacedPayloads(batch, items);
        await finishDirectImportBatch(batch);
      } else if (batch.phase === "prepared") {
        for (const [index, plan] of batch.items.entries()) {
          if (plan.mode === "payload") await readImportPayload(items[index]);
          for (const entry of plan.entries)
            if (!entry.write_required) await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
        }
        if (destinations.size) {
          await trackDestinationWrites(batch.operation_id, paths, async () => {
            for (const destination of destinations.values()) {
              await destination.directory.removeEntry(destination.name);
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
