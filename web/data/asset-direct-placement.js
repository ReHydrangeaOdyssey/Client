import {opfsDirectory} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {allocateLocalId} from "./offline-store.js";
import {assetHash, writeAssetBlob, writeAssetSource} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, pendingImportBatches,
  prepareDirectImportBatch, readDirectRecoveryItems, transitionPlannedImportBatch} from "./asset-import-batches.js";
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

async function placeOne(target, plan, signal) {
  const {file} = target;
  const created = [];
  let sha256 = target.item.content_sha256;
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
      const handle = await directory.getFileHandle(name, {create: true});
      created.push(entry);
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
    return {result: created.some(entry => entry.previous_existed) ? "overwritten" :
      created.length ? "new_saved" : "identical", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      for (const entry of created) await revertPath(entry);
    } catch (restoreError) {
      throw requireRecovery(new AggregateError([error, restoreError], error.message));
    }
    if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE")
      return {result: null, stopped: error};
    return {result: "failed", reason: error.supportCode ?? "ASSET_IMPORT_FAILED", error};
  }
}

async function verifyPrevious(entry, signal) {
  const destination = await readDestination(entry.destination_path);
  const file = await destination?.handle.getFile();
  if (!file || await assetHash(file, signal) !== entry.previous_sha256)
    throw new Error("上書き確認後に既存素材が変わりました。");
  return file;
}

async function backupPrevious(entry, signal) {
  const file = await verifyPrevious(entry, signal);
  const parts = entry.backup_path.slice(2).split("/");
  const name = parts.pop();
  const {handle} = await writeAssetBlob(await opfsDirectory(parts, true), name, file, signal);
  if (await assetHash(await handle.getFile(), signal) !== entry.previous_sha256)
    throw new Error("既存素材のバックアップを検証できません。");
}

async function revertPath(entry) {
  const destination = await readDestination(entry.destination_path);
  if (!entry.previous_existed) {
    if (destination) await destination.directory.removeEntry(destination.name);
    if (await readDestination(entry.destination_path)) throw new Error("未確定の素材が残っています。");
    return;
  }
  const current = await destination?.handle.getFile();
  const digest = await assetHash(current);
  if (digest === entry.previous_sha256) return;
  if (current && digest !== entry.new_sha256) throw new Error("復元対象の既存素材が変わりました。");
  const backup = await readDestination(entry.backup_path);
  const previous = await backup?.handle.getFile();
  if (!previous || await assetHash(previous) !== entry.previous_sha256)
    throw new Error("既存素材のバックアップを確認できません。");
  const parts = entry.destination_path.slice(2).split("/");
  const name = parts.pop();
  await writeAssetBlob(await opfsDirectory(parts, true), name, previous);
  await verifyPrevious(entry);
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
  }
  const operationId = await allocateLocalId("operation_id");
  let batch = await prepareDirectImportBatch({
    operationId, jobId: job.job_id, attemptId: job.attempt_id, generationId,
    placements: targets.map(({item, paths, retainedPaths, replacements, approvedAt, group}) =>
      ({importId: item.import_id, paths, retainedPaths, replacements, size: item.size_bytes, approvedAt, group,
        payloadHash: item.state === "ready" ? item.content_sha256 : null})),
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
      [...changedPaths, ...backups.map(entry => entry.backup_path)], write, job);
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
  const backupPaths = entries.map(entry => entry.backup_path).filter(Boolean);
  if (!placed.length && !backupPaths.length) return;
  const paths = [...entries.map(entry => entry.destination_path), ...backupPaths,
    ...placed.map(item => importPayloadPath(item.import_id))];
  await trackDestinationWrites(batch.operation_id, paths, async () => {
    for (const item of placed) await removeCommittedPayload(item);
    for (const path of backupPaths) {
      const backup = await readDestination(path);
      if (backup) await backup.directory.removeEntry(backup.name);
    }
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
  for (let batch of await pendingImportBatches()) {
    try {
      const items = await readDirectRecoveryItems(batch);
      const written = batch.items.flatMap(item => item.entries.filter(entry => entry.write_required));
      const paths = written.map(entry => entry.destination_path);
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
        await verifyBatchWriterStopped(batch, paths);
      if (batch.phase === "committed") {
        for (const [index, item] of items.entries()) {
          for (const entry of batch.items[index].entries) {
            if (!entry.write_required) {
              await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
              continue;
            }
            const destination = destinations.get(entry.destination_path);
            if (!["new_saved", "overwritten"].includes(item.result)) {
              if (entry.previous_existed) await verifyPrevious(entry);
              else if (destination) throw new Error("確定対象外の保存先に素材が残っています。");
              continue;
            }
            const file = await destination?.handle.getFile();
            if (file?.size !== item.size_bytes || await assetHash(file) !== item.content_sha256)
              throw new Error("確定済みの素材が配置記録と一致しません。");
            await validateImportFormat(file, item.original_filename.split(".").at(-1));
          }
        }
        await cleanPlacement(batch, items);
        await finishDirectImportBatch(batch);
      } else if (batch.phase === "prepared" || batch.phase === "planned") {
        for (const [index, plan] of batch.items.entries()) {
          if (plan.mode === "payload") await readImportPayload(items[index]);
          for (const entry of plan.entries)
            if (!entry.write_required) await verifyRetainedPath(entry.destination_path, entry.new_size_bytes, entry.previous_sha256);
        }
        if (mutated.length) {
          await trackDestinationWrites(batch.operation_id,
            [...paths, ...written.map(entry => entry.backup_path).filter(Boolean)], async () => {
            for (const entry of mutated) await revertPath(entry);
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
      throw requireRecovery(error);
    }
  }
}
