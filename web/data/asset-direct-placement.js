import {opfsDirectory} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {allocateLocalId} from "./offline-store.js";
import {assetHash, writeAssetBlob, writeAssetSource} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {commitDirectImportBatch, finishDirectImportBatch, pendingImportBatches,
  prepareDirectImportBatch, readBatchRepairs, readDirectRecoveryItems, storeBatchRepair,
  transitionPlannedImportBatch} from "./asset-import-batches.js";
import {trackDestinationWrites, verifyBatchWriterStopped} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";
import {importPayloadPath, readImportPayload, removeCommittedPayload,
  restoreImportPayload, verifiedPayloadHandle} from "./asset-import-payloads.js";

function requireRecovery(cause, operationId = null) {
  const message = operationId === null ? "直接配置の耐久記録を確認してください。"
    : `素材操作 ${operationId} の復旧が必要です。 ${cause.message}`;
  return Object.assign(new Error(message, {cause}), {
    supportCode: "ASSET_IMPORT_RECOVERY_REQUIRED",
    reason: cause.reason,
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

async function previousFromSibling(entry, siblings) {
  const extension = entry.destination_path.split(".").at(-1);
  for (const sibling of siblings) {
    if (sibling === entry || sibling.previous_sha256 !== entry.previous_sha256) continue;
    for (const path of [sibling.backup_path, sibling.destination_path]) {
      if (!path) continue;
      const copy = await readDestination(path);
      const file = await copy?.handle.getFile();
      if (!file || await assetHash(file) !== entry.previous_sha256) continue;
      await validateImportFormat(file, extension);
      return file;
    }
  }
  return null;
}

async function revertPath(entry, siblings = []) {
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
  const saved = await backup?.handle.getFile();
  const previous = await assetHash(saved) === entry.previous_sha256 ? saved : await previousFromSibling(entry, siblings);
  if (!previous) throw new Error("既存素材のバックアップを確認できません。");
  const parts = entry.destination_path.slice(2).split("/");
  const name = parts.pop();
  await writeAssetBlob(await opfsDirectory(parts, true), name, previous, undefined, entry.previous_sha256);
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

async function removeEmptyBackupDirectory(parts) {
  const name = parts.at(-1);
  try {
    const parent = await opfsDirectory(parts.slice(0, -1));
    const directory = await parent.getDirectoryHandle(name);
    for await (const _entry of directory.entries()) return;
    await parent.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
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

async function planCommittedRepairs(batch, items, existing = [], provided = null) {
  const repairs = [];
  let unresolved = null;
  for (const [index, item] of items.entries()) {
    const plan = batch.items[index];
    const successful = ["new_saved", "overwritten", "identical"].includes(item.result);
    const extension = item.original_filename.split(".").at(-1);
    const missing = [];
    const damaged = new Map();
    const saved = existing.find(record => record.scope_import_id === item.import_id);
    const offered = provided?.size === item.size_bytes && provided.sha256 === item.content_sha256;
    let sourcePath;
    for (const entry of plan.entries) {
      const path = entry.destination_path;
      const destination = await readDestination(path);
      if (!successful) {
        if (entry.previous_existed) await verifyPrevious(entry);
        else if (destination) throw new Error("確定対象外の保存先に素材が残っています。");
        continue;
      }
      if (!destination) {
        missing.push(path);
        continue;
      }
      const file = await destination.handle.getFile();
      const sha256 = await assetHash(file);
      if (file.size !== item.size_bytes || sha256 !== item.content_sha256) {
        const planned = saved?.phase === "prepared" && saved.entries.some(entry =>
          entry.path === path && entry.expected_before_sha256 === sha256 && entry.source_path !== null);
        if (planned || !saved) {
          damaged.set(path, sha256);
          continue;
        }
        throw Object.assign(new Error("確定済みの素材が配置記録と一致しません: " + path),
          {reason:"committed_hash_mismatch"});
      }
      await validateImportFormat(file, extension);
      sourcePath ??= path;
    }
    const paths = [...missing, ...damaged.keys()];
    if (!paths.length) continue;
    if (saved?.phase === "committed")
      throw new Error("確定した素材修復の保存先が欠落しています。");
    if (saved?.phase === "prepared") {
      repairs.push({paths, damaged, plan, item});
      continue;
    }
    if (!sourcePath && plan.mode === "payload") {
      try {
        const payload = (await verifiedPayloadHandle(item)).file;
        await validateImportFormat(payload, extension);
        sourcePath = importPayloadPath(item.import_id);
      } catch (error) {
        if (error.name !== "NotFoundError" && error.supportCode !== "ASSET_PAYLOAD_INVALID") throw error;
      }
    }
    if (!sourcePath && offered) {
      repairs.push({paths, damaged, sourcePath:null, plan, item});
      continue;
    }
    if (!sourcePath) {
      const details = paths.map(path => `${path}（${damaged.has(path) ? "内容不一致" : "欠落"}）`);
      unresolved ??= Object.assign(new Error([
        `「${item.original_filename}」を復元する正常なコピーがありません。`,
        ...details,
        "元の素材をファイル、フォルダー、またはZIPから選んで修復してください。",
      ].join("\n")),
        {reason:damaged.size ? "committed_hash_mismatch" : "committed_missing"});
      continue;
    }
    repairs.push({paths, damaged, sourcePath, plan, item});
  }
  return {repairs, unresolved};
}

async function committedRepairPlan(batch, repair, repairId = null, confirmedAt = null) {
  const affected = new Set(repair.paths);
  return storeBatchRepair(batch, {
    schema_version:1, repair_id:repairId ?? await allocateLocalId("operation_id"), operation_id:batch.operation_id,
    phase:"prepared", action:"repair", scope_import_id:repair.item.import_id, base_phase:"committed", confirmed_at:confirmedAt,
    entries:repair.plan.entries.map(({destination_path:path,new_sha256:sha256}) => ({
      path, expected_before_sha256:affected.has(path) ? repair.damaged.get(path) ?? null : sha256, expected_after_sha256:sha256,
      source_path:affected.has(path) ? repair.sourcePath : null, import_id:repair.item.import_id,
    })),
  });
}

function repairPayloadPath(repairId) {
  return `./cache/temp/asset_repair/${repairId}/payload`;
}

// Called with both asset locks held and the previous writer stopped.
export async function prepareProvidedAssetRepair(sceneAssets, file, confirmReplace, skipUnmatched = false) {
  const provided = {size:file.size, sha256:await assetHash(file)};
  const matches = [];
  for (const batch of await pendingImportBatches()) {
    if (batch.phase !== "committed") continue;
    const items = await readDirectRecoveryItems(batch);
    const existing = await readBatchRepairs(batch);
    if (existing.some(plan => plan.phase !== "committed")) continue;
    await checkRecoveryDictionary(sceneAssets, batch, items);
    const {repairs} = await planCommittedRepairs(batch, items, existing, provided);
    for (const repair of repairs) {
      if (repair.sourcePath === null && !existing.some(plan => plan.scope_import_id === repair.item.import_id))
        matches.push({batch, repair});
    }
  }
  if (!matches.length && skipUnmatched) return false;
  if (matches.length !== 1) throw new Error(matches.length
    ? "このファイルが一致する修復対象が複数あります。"
    : "選んだファイルのサイズ・SHA-256と一致する復元対象がありません。");
  const [{batch, repair}] = matches;
  const writerPaths = batch.items.flatMap(plan => [
    ...plan.entries.filter(entry => entry.write_required).map(entry => entry.destination_path),
    ...(plan.native_move ? [importPayloadPath(plan.import_id)] : []),
  ]);
  await verifyBatchWriterStopped(batch, writerPaths);
  await validateImportFormat(file, repair.item.original_filename.split(".").at(-1));
  if (repair.damaged.size && !await confirmReplace?.({name:repair.item.original_filename, paths:repair.paths,
    damaged:[...repair.damaged.keys()], sha256:provided.sha256}))
    throw new Error("破損した素材の修復は承認されませんでした。");
  const repairId = await allocateLocalId("operation_id");
  repair.sourcePath = repairPayloadPath(repairId);
  const path = repair.sourcePath;
  await trackDestinationWrites(batch.operation_id, [...writerPaths, path],
    () => restoreMissingCommittedPath(path, {source:file, ...provided}), batch);
  await committedRepairPlan(batch, repair, repairId, Date.now());
  return true;
}

async function recoverCommittedRepairs(batch, items, writerPaths) {
  const existing = await readBatchRepairs(batch);
  const pending = existing.filter(plan => plan.phase !== "committed");
  if (pending.length > 1 || new Set(existing.map(plan => plan.scope_import_id)).size !== existing.length)
    throw new Error("同じ素材操作に競合する修復記録があります。");
  const {repairs:needed, unresolved} = await planCommittedRepairs(batch, items, existing);
  const ordered = needed.sort((left, right) =>
    Number(right.item.import_id === pending[0]?.scope_import_id) -
    Number(left.item.import_id === pending[0]?.scope_import_id));
  for (const plan of pending) {
    if (plan.phase !== "prepared" || plan.action !== "repair")
      throw new Error("既存の素材修復を再開できません。");
    if (!needed.some(repair => repair.item.import_id === plan.scope_import_id))
      await storeBatchRepair(batch, {...plan, phase:"committed"}, plan);
  }
  for (const repair of ordered) {
    const prior = existing.find(plan => plan.scope_import_id === repair.item.import_id);
    await verifyBatchWriterStopped(batch, writerPaths);
    const plan = prior ?? await committedRepairPlan(batch, repair);
    const entries = plan.entries.filter(entry => repair.paths.includes(entry.path));
    const evidence = entries.flatMap(entry => entry.expected_before_sha256 ? [repairEvidencePath(plan, entry)] : []);
    await trackDestinationWrites(batch.operation_id, [...writerPaths, ...repair.paths, ...evidence], async () => {
      for (const entry of entries) {
        const {path, source_path:sourcePath} = entry;
        const source = sourcePath && await readDestination(sourcePath);
        const file = await source?.handle.getFile();
        if (file?.size !== repair.item.size_bytes || await assetHash(file) !== repair.item.content_sha256)
          throw new Error("修復計画の入力を確認できません: " + path);
        await validateImportFormat(file, repair.item.original_filename.split(".").at(-1));
        const replacement = {source:file, sha256:repair.item.content_sha256, size:repair.item.size_bytes};
        if (entry.expected_before_sha256)
          await replaceDamagedCommittedPath(plan, entry, replacement);
        else await restoreMissingCommittedPath(path, replacement);
      }
    }, batch);
    await storeBatchRepair(batch, {...plan, phase:"committed"}, plan);
  }
  if (unresolved) throw unresolved;
  const completed = await readBatchRepairs(batch);
  const stagedPaths = completed.flatMap(plan => plan.confirmed_at === null ? [] : [repairPayloadPath(plan.repair_id)]);
  if (completed.length) await trackDestinationWrites(batch.operation_id, [...writerPaths, ...stagedPaths], async () => {
    for (const plan of completed) {
      for (const entry of plan.entries) {
        if (!entry.expected_before_sha256 || entry.expected_before_sha256 === entry.expected_after_sha256) continue;
        const path = repairEvidencePath(plan, entry);
        const evidence = await readDestination(path);
        if (!evidence || await assetHash(await evidence.handle.getFile()) !== entry.expected_before_sha256)
          throw new Error("退避した破損素材を確認できません: " + path);
      }
      if (plan.confirmed_at === null) continue;
      const path = repairPayloadPath(plan.repair_id);
      const payload = await readDestination(path);
      if (!payload) continue;
      const expected = plan.entries.find(entry => entry.source_path === path)?.expected_after_sha256;
      if (!expected || await assetHash(await payload.handle.getFile()) !== expected)
        throw new Error("修復用の素材を確認できません: " + path);
      await payload.directory.removeEntry(payload.name);
    }
  }, batch);
}

function repairEvidencePath(plan, entry) {
  return `./cache/temp/asset_repair/${plan.repair_id}/evidence/${plan.entries.indexOf(entry)}`;
}

async function replaceDamagedCommittedPath(plan, entry, replacement) {
  const target = await readDestination(entry.path);
  const damaged = await target?.handle.getFile();
  const path = repairEvidencePath(plan, entry);
  const evidence = await readDestination(path);
  const before = entry.expected_before_sha256;
  if (damaged && await assetHash(damaged) !== before)
    throw new Error("確認後に破損素材が変更されました: " + entry.path);
  if (!evidence) {
    if (!damaged) throw new Error("破損素材の退避を確認できません: " + entry.path);
    await restoreMissingCommittedPath(path, {source:damaged, sha256:before, size:damaged.size});
  } else if (await assetHash(await evidence.handle.getFile()) !== before) {
    throw new Error("退避した破損素材が確認時の内容と一致しません: " + path);
  }
  if (!target) {
    await restoreMissingCommittedPath(entry.path, replacement);
    return;
  }
  await writeAssetBlob(target.directory, target.name, replacement.source, undefined, replacement.sha256);
  await verifyRetainedPath(entry.path, replacement.size, replacement.sha256);
}

async function restoreMissingCommittedPath(path, repair) {
  if (await readDestination(path)) throw new Error("復元先に別の素材があります: " + path);
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  const parent = await opfsDirectory(parts, true);
  try {
    await writeAssetBlob(parent, name, repair.source, undefined, repair.sha256);
    await verifyRetainedPath(path, repair.size, repair.sha256);
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    const destination = await readDestination(path);
    if (destination && (await destination.handle.getFile()).size === 0)
      await destination.directory.removeEntry(name);
    throw error;
  }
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
