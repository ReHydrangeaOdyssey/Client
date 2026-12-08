import {boundary, writeFile} from "../shared/io.js";
import {writeAssetBlob} from "./asset-blob.js";
import {clientDataUrl, download} from "./asset-source.js";
import {FEATURE_FILES, checkedBytes, commonFile, readStagedEntry, readVerifiedEntry} from "./game-assets-files.js";

export async function collectStagedEntries(wasm, entries, stage, {previousStage, redownload, checkLocalScene, onProgress, signal}) {
  const files = {};
  const failures = [];
  let sharedFailure = false;
  const total = entries.length;
  let bytesTotal = entries.reduce((sum, entry) => sum + entry.size_bytes, 0);
  let receivedBytes = 0;
  let completed = 0;
  onProgress("ゲームデータを取得・検証中", completed, total);
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (!redownload) {
      const saved = await readStagedEntry(wasm, stage, entry, files, checkLocalScene);
      if (saved.ok) {
        bytesTotal -= entry.size_bytes;
        onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
        continue;
      }
      if (saved.kind === "invalid_published_data") {
        failures.push(saved);
        sharedFailure = true;
        bytesTotal -= entry.size_bytes;
        continue;
      }
    }
    const reusable = await reuseCommonEntry(wasm, stage, entry, files, checkLocalScene)
      ?? (previousStage && await reusePublishedEntry(wasm, previousStage, stage, entry, files, checkLocalScene));
    if (reusable?.ok) {
      bytesTotal -= entry.size_bytes;
      onProgress("ゲームデータを取得・検証中", ++completed, total, {received:receivedBytes, total:bytesTotal});
      continue;
    }
    let currentBytes = 0;
    const prepared = await boundary(() => stageFile(wasm, entry, stage, files, signal, count => {
      currentBytes = count;
      onProgress("ゲームデータを取得・検証中", completed, total,
        {received: receivedBytes + currentBytes, total: bytesTotal});
    }, checkLocalScene));
    receivedBytes += currentBytes;
    signal?.throwIfAborted();
    const outcome = prepared.ok ? prepared.value : prepared;
    if (!outcome.ok) {
      failures.push({...outcome, path: entry.path});
      if (!FEATURE_FILES.has(entry.kind) || outcome.kind === "invalid_published_data") sharedFailure = true;
    } else {
      onProgress("ゲームデータを取得・検証中", ++completed, total);
    }
  }
  return {files, failures, sharedFailure};
}

async function reusePublishedEntry(wasm, previousStage, stage, entry, files, checkLocalScene) {
  let file;
  const verified = await readVerifiedEntry(wasm, entry, files, async () => {
    file = await (await previousStage.getFileHandle(entry.sha256)).getFile();
    return file;
  }, checkLocalScene);
  if (!verified.ok) return null;
  await writeAssetBlob(stage, entry.sha256, file, undefined, entry.sha256);
  return verified;
}
async function reuseCommonEntry(wasm, stage, entry, files, checkLocalScene) {
  let bytes;
  try {
    bytes = await commonFile(entry);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  if (!bytes || !(await checkedBytes(entry, bytes)).ok) return null;
  await writeFile(stage, entry.sha256, bytes);
  return readStagedEntry(wasm, stage, entry, files, checkLocalScene);
}
async function stageFile(wasm, entry, stage, files, signal, onBytes, checkLocalScene) {
  const received = await download(clientDataUrl(entry.path), entry.size_bytes, {signal, onBytes});
  if (!received.ok) return received;
  const checked = await checkedBytes(entry, received.value);
  if (!checked.ok) return checked;
  await writeFile(stage, entry.sha256, checked.value);
  return readStagedEntry(wasm, stage, entry, files, checkLocalScene);
}
