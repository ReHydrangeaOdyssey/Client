import {opfsDirectory} from "../shared/io.js";
import {assetHash, writeAssetBlob, writeAssetSource} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {allocateLocalId} from "./offline-store.js";
import {recordStagedImportItems} from "./asset-import-records.js";

const PAYLOAD_ROOT = ["cache", "temp", "user_import"];
const PART = "payload.part";
const PAYLOAD = "payload";

export function importPayloadPath(importId) {
  if (!Number.isSafeInteger(importId) || importId < 1) throw new Error("不正な素材取込IDです。");
  return "./" + [...PAYLOAD_ROOT, String(importId), PAYLOAD].join("/");
}

export async function readImportPayload(item) {
  const {file} = await verifiedPayloadHandle(item);
  return {name:item.original_filename, size:file.size, slice:file.slice.bind(file)};
}

export async function verifiedPayloadHandle(item) {
  const path = importPayloadPath(item.import_id);
  const parts = path.slice(2).split("/");
  const directory = await opfsDirectory(parts.slice(0, -1));
  const handle = await directory.getFileHandle(PAYLOAD);
  const file = await handle.getFile();
  if (file.size !== item.size_bytes || await assetHash(file) !== item.content_sha256)
    throw Object.assign(new Error("配置待ちの素材が検証記録と一致しません。"), {supportCode:"ASSET_PAYLOAD_INVALID"});
  return {handle, file};
}

export async function restoreImportPayload(item, file) {
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)], true);
  await writeAssetBlob(directory, PAYLOAD, file);
  await verifiedPayloadHandle(item);
}

export async function removeCommittedPayload(item) {
  try {
    await readImportPayload(item);
  } catch (error) {
    if (error.name === "NotFoundError") return;
    throw error;
  }
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)]);
  await removeIfPresent(directory, PAYLOAD);
}

async function removeIfPresent(directory, name) {
  try {
    await directory.removeEntry(name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

async function stageOne(item, source, signal) {
  if (source.name !== item.original_filename || source.size !== item.size_bytes)
    throw Object.assign(new Error("登録時と素材の名前またはサイズが異なります。"),
      {supportCode:"ASSET_IMPORT_SOURCE_UNAVAILABLE"});
  const directory = await opfsDirectory([...PAYLOAD_ROOT, String(item.import_id)], true);
  const extension = item.original_filename.split(".").at(-1);
  try {
    const part = await directory.getFileHandle(PART, {create: true});
    const sha256 = await writeAssetSource(part, source, signal);
    if (item.content_sha256 !== null && item.content_sha256 !== sha256)
      throw new Error("再選択した素材が取込時の検証記録と一致しません。");
    const snapshot = await part.getFile();
    if (snapshot.size !== item.size_bytes || await assetHash(snapshot, signal) !== sha256)
      throw new Error("配置待ち素材の一時保存が一致しません。");
    await validateImportFormat(snapshot, extension);
    const {handle} = await writeAssetBlob(directory, PAYLOAD, snapshot, signal);
    const saved = await handle.getFile();
    if (saved.size !== item.size_bytes || await assetHash(saved, signal) !== sha256)
      throw new Error("配置待ち素材の読戻し検証に失敗しました。");
    await removeIfPresent(directory, PART);
    return {importId:item.import_id, state:"ready", sha256};
  } catch (error) {
    if (error.ioStopUnconfirmed) throw error;
    try {
      await removeIfPresent(directory, PART);
      await removeIfPresent(directory, PAYLOAD);
    } catch (cleanupError) {
      throw Object.assign(new AggregateError([error, cleanupError], "配置待ちの一時保存を解除できません。"),
        {supportCode:"ASSET_IMPORT_RECOVERY_REQUIRED"});
    }
    throw error;
  }
}

// The import Controller holds the asset locks. Tickets cover the entire stage batch.
export async function stageImportPayloads(job, entries, signal) {
  const operationId = await allocateLocalId("operation_id");
  const paths = entries.flatMap(({item}) => [PART, PAYLOAD].map(name =>
    "./" + [...PAYLOAD_ROOT, String(item.import_id), name].join("/")));
  const outcomes = [];
  let stopped;
  await trackDestinationWrites(operationId, paths, async () => {
    for (const {item, source} of entries) {
      if (signal.aborted) break;
      try {
        const file = source.openDirect ? source.openDirect() : await source.useFile(file => file);
        outcomes.push(await stageOne(item, file, signal));
      } catch (error) {
        if (error.ioStopUnconfirmed || error.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED") throw error;
        if (signal.aborted || error.name === "QuotaExceededError" || error.supportCode === "ASSET_IMPORT_SOURCE_UNAVAILABLE") {
          stopped = error;
          break;
        }
        outcomes.push({importId:item.import_id, state:"failed", reason:error.supportCode ?? "ASSET_IMPORT_FAILED", error});
      }
    }
  }, job);
  if (outcomes.length) await recordStagedImportItems(job, outcomes);
  return {outcomes, stopped};
}
