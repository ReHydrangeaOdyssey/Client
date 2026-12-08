import {opfsDirectory} from "../shared/io.js";
import {assetHash, writeAssetBlob} from "./asset-blob.js";
import {validateImportFormat} from "./asset-import-format.js";

export async function exists(directory, name) {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error.name === "NotFoundError") return false;
    throw error;
  }
}

export async function readDestination(path) {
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

export async function verifyPrevious(entry, signal) {
  const destination = await readDestination(entry.destination_path);
  const file = await destination?.handle.getFile();
  if (!file || await assetHash(file, signal) !== entry.previous_sha256)
    throw new Error("上書き確認後に既存素材が変わりました。");
  return file;
}

export async function backupPrevious(entry, signal) {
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

export async function revertPath(entry, siblings = []) {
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

export async function verifyRetainedPath(path, size, sha256, signal) {
  const destination = await readDestination(path);
  const file = await destination?.handle.getFile();
  if (file?.size !== size || await assetHash(file, signal) !== sha256)
    throw new Error("既存素材が確認時の内容と一致しません。");
}

export async function removeEmptyBackupDirectory(parts) {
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
