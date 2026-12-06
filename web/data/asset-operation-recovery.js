import {assetPolicy, digest, opfsDirectory, writeFile} from "../shared/io.js";
import {allocateLocalId, deletionPolicy, offlineTransaction, withLocks} from "./offline-store.js";
import {validateImportFormat} from "./asset-import-format.js";

const OPERATION_ROOT = ["cache", "temp", "asset_ops"];
const JOURNAL = "journal.json";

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

async function contentHash(file) {
  return file ? digest(await file.arrayBuffer()) : null;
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
    if (backup) await writeFile(parent, parts.at(-1), backup);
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
  await root.removeEntry(name, {recursive: true});
}

async function operationRoot() {
  try {
    return await opfsDirectory(OPERATION_ROOT);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

async function recoverUnderWriterLock() {
  const root = await operationRoot();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    try {
      await recoverOperation(root, name, directory);
    } catch (error) {
      throw new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error});
    }
  }
}

// The caller holds the shared or exclusive data writer lock.
export async function requireSettledAssetOperations(path = null) {
  const root = await operationRoot();
  if (!root) return;
  for await (const [name, directory] of root.entries()) {
    let journal;
    try {
      journal = await readOperationJournal(name, directory);
    } catch (error) {
      throw new Error(`素材操作 ${name} の復元が必要です（recovery_required）: ${error.message}`, {cause: error});
    }
    if (path === null || journal.entries.some(entry => entry.destination_path === path)) {
      const detail = path === null ? "" : `: ${path}`;
      throw new Error(`素材操作 ${name} の復元が必要です（recovery_required）${detail}`);
    }
  }
}

export function recoverAssetOperations() {
  return withLocks(["reorsg-data-write"], recoverUnderWriterLock);
}

async function prepareEntries(paths, operationId, file, approvedHashes) {
  const sha256 = await contentHash(file);
  const entries = [];
  const previousFiles = [];
  for (const path of paths) {
    const previous = await readFile(path);
    const previousHash = await contentHash(previous);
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
  for (const path of paths) previous.push([path, await contentHash(await readFile(path))]);
  return {generationId, hash, paths, group, previous};
}

function confirmedImport(receipt, confirmed) {
  if (JSON.stringify(receipt) !== JSON.stringify(confirmed))
    throw new Error("確認後に辞書・取り込み元または保存先が変更されました。再度確認してください。");
  return new Map(receipt.previous);
}

async function replaceImportedAsset(paths, file, approvedHashes) {
  const operationId = await allocateLocalId("operation_id");
  const {entries, previousFiles} = await prepareEntries(paths, operationId, file, approvedHashes);
  const journal = {schema_version: 2, operation_id: operationId, kind: "multi_path_import", phase: "prepared", entries};
  const root = await opfsDirectory(OPERATION_ROOT, true);
  const name = String(operationId);
  const directory = await root.getDirectoryHandle(name, {create: true});
  const persist = async phase => {
    const text = JSON.stringify({...journal, phase});
    const checked = assetPolicy("assetOperationJournal", text, operationId);
    if (!checked.ok) throw new Error(checked.error);
    await writeFile(directory, JOURNAL, text);
  };
  let prepared = false;
  try {
    await persist("prepared");
    prepared = true;
    const backup = await directory.getDirectoryHandle("backup", {create: true});
    for (const [index, previous] of previousFiles.entries()) {
      if (!previous) continue;
      await writeFile(backup, String(index), previous);
      if (await contentHash(await readFile(entries[index].backup_path)) !== entries[index].previous_sha256)
        throw new Error(`旧素材の退避検証に失敗しました: ${entries[index].destination_path}`);
    }
    await writeFile(directory, "staged", file);
    const staged = await (await directory.getFileHandle("staged")).getFile();
    if (staged.size !== file.size || await contentHash(staged) !== entries[0].new_sha256)
      throw new Error("新素材の一時保存を検証できませんでした。");
    await persist("staged");
    for (const path of paths) {
      const parts = path.slice(2).split("/");
      await writeFile(await opfsDirectory(parts.slice(0, -1), true), parts.at(-1), staged);
    }
    await persist("installed");
    await verifyDestinations(journal, true);
    await persist("committed");
  } catch (error) {
    try {
      if (prepared) await recoverOperation(root, name, directory);
      else await root.removeEntry(name, {recursive: true});
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], `素材操作 ${name} の復元が必要です（recovery_required）: ${recoveryError.message}`);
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
  return withLocks(["reorsg-data-write"], async () => {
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
  return withLocks(["reorsg-data-write"], async () => {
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
    const receipt = await importReceipt(destinations.value, dictionary.generationId, record.content_sha256, group);
    if (!confirmed) return {status: "matched_pending_confirmation", receipt};
    const approvedHashes = confirmedImport(receipt, confirmed);

    const updated = assetPolicy("removeAssetAssignment", text, id);
    if (!updated.ok) throw new Error(updated.error);
    await validateImportFormat(source, extension);
    await replaceImportedAsset(receipt.paths, source, approvedHashes);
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

async function savePendingAsset(file, name, hash, pending) {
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
    await writeFile(target, "source", file);
    const saved = await (await target.getFileHandle("source")).getFile();
    if (saved.size !== file.size || await contentHash(saved) !== hash)
      throw new Error("保留素材の読戻し検証に失敗しました。");
    await writeFile(target, "assignments-next.json", next);
    const record = await (await target.getFileHandle("assignments-next.json")).getFile();
    if (record.size !== next.byteLength || await contentHash(record) !== await digest(next))
      throw new Error("素材の保留記録の読戻し検証に失敗しました。");
    await target.removeEntry("assignments-next.json");
    await writeFile(directory, "assignments.json", next);
  } catch (error) {
    try {
      await directory.removeEntry(id, {recursive: true});
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message);
    }
    throw error;
  }
  return {status: "unmatched_saved", importId};
}

export async function importSelectedAsset({sceneAssets, file, deletionGeneration, selection = null, pending = null, confirmed = null}) {
  if (!file.size)
    throw Object.assign(new Error("空の素材は保存できません。"), {supportCode: "ASSET_IMPORT_EMPTY_FILE"});
  const extension = file.name.split(".").at(-1);
  return withLocks(["reorsg-data-write"], async () => {
    await offlineTransaction((_state, control) => ({answer: deletionPolicy("guard", control, deletionGeneration)}));
    await recoverUnderWriterLock();
    const dictionary = await sceneAssets.importDictionary(extension);
    const bytes = await file.arrayBuffer();
    if (bytes.byteLength !== file.size)
      throw Object.assign(new Error("取り込み元のファイルが変更されました。"), {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const hash = await digest(bytes);
    const generationId = dictionary?.generationId ?? null;
    if (selection && (selection.generationId !== generationId || selection.hash !== hash))
      throw Object.assign(new Error("候補表示後に辞書または素材が変更されました。ファイルを再選択してください。"),
        {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    const match = assetPolicy("dictionaryImportPlan", dictionary?.text ?? "{}", file.name, file.size, hash, selection?.group ?? null);
    if (!match.ok) throw new Error(match.error);
    const snapshot = new Blob([bytes]);
    if (pending) {
      if (pending.generationId !== generationId || pending.hash !== hash
          || !["unmatched", "selection_required"].includes(match.value.status))
        throw new Error("保留の確認後に辞書または素材が変更されました。");
      await validateImportFormat(snapshot, extension);
      return savePendingAsset(snapshot, file.name, hash, pending);
    }
    if (match.value.status !== "matched")
      return {...match.value, generationId, hash};
    const paths = assetPolicy("assetOperationDestinations", match.value.paths.map(path => "./assets/" + path));
    if (!paths.ok) throw new Error(paths.error);
    await validateImportFormat(snapshot, extension);
    const receipt = await importReceipt(paths.value, generationId, hash, selection?.group ?? null);
    if (!confirmed && receipt.previous.some(([, previous]) => previous !== null && previous !== hash))
      return {status: "overwrite_confirmation_required", receipt};
    const approvedHashes = confirmed ? confirmedImport(receipt, confirmed) : new Map();
    await replaceImportedAsset(paths.value, snapshot, approvedHashes);
    return {status: "dictionary_matched"};
  });
}
