import {digest, writeFile} from "../../shared/io.js";

export const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
export const FILENAME = "assets_dict.json";
export const GENERATIONS_PATH = ["assets", "dict", "generations"];

export async function readVerifiedDictionary(directory, extension, metadata) {
  const source = await directory.getDirectoryHandle(extension);
  const file = await (await source.getFileHandle(FILENAME)).getFile();
  if (file.size !== metadata.sizeBytes)
    throw Object.assign(new Error(`Dictionary generation size mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
  const bytes = await file.arrayBuffer();
  if (await digest(bytes) !== metadata.sha256)
    throw Object.assign(new Error(`Dictionary generation SHA-256 mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
  return bytes;
}

export async function writeVerifiedDictionary(generation, key, bytes, metadata) {
  const directory = await generation.getDirectoryHandle(key, {create: true});
  await writeFile(directory, FILENAME, bytes);
  await readVerifiedDictionary(generation, key, metadata);
}
