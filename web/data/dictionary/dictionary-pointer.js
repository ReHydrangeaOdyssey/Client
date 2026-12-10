import {digest, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {selectedClientBuild} from "../client-build/client-build-storage.js";
import {policy} from "./dictionary-policy.js";

export const ACTIVE_RECORD_FILENAME = "active.json";
export const ACTIVE_DICTIONARY_PATH = "./assets/dict/active.json";

// The caller holds the asset writer locks and has verified the durable Active reference.
export async function syncDictionaryPointer(record) {
  const checked = policy("dictionaryGeneration", JSON.stringify(record));
  const directory = ["assets", "dict"];
  const path = [...directory, ACTIVE_RECORD_FILENAME];
  const bytes = new TextEncoder().encode(JSON.stringify(checked));
  const expected = await digest(bytes);
  const matches = async () => {
    const file = await readOpfsFileIfPresent(path);
    return file?.size === bytes.byteLength && await digest(await file.arrayBuffer()) === expected;
  };
  if (await matches()) return;
  await writeFile(await opfsDirectory(directory), ACTIVE_RECORD_FILENAME, bytes);
  if (!await matches())
    throw Object.assign(new Error("使用中の素材辞書の参照情報を保存後に確認できませんでした。"),
      {supportCode:"DICTIONARY_POINTER_SYNC_FAILED", assetPath:ACTIVE_DICTIONARY_PATH});
}

export async function readActiveRecord(directory) {
  const build = selectedClientBuild();
  if (build) return policy("dictionaryGeneration", JSON.stringify(build.dictionary));
  let handle;
  try {
    handle = await directory.getFileHandle(ACTIVE_RECORD_FILENAME);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  const file = await handle.getFile();
  if (file.size > policy("jsonByteLimit")) throw new Error("Dictionary active record exceeds the size limit");
  return policy("dictionaryGeneration", new TextDecoder("utf-8", {fatal: true}).decode(await file.arrayBuffer()));
}
