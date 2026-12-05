import {assetPolicy, digest, fetchBytes, opfsDirectory, writeFile} from "../shared/io.js";
import {allocateLocalId, withLocks} from "./offline-store.js";

const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
const FILENAME = "assets_dict.json";
const STAGING_PATH = ["cache", "temp", "asset_dictionary"];
const GENERATIONS_PATH = ["assets", "dict", "generations"];

function policy(method, ...args) {
  const result = assetPolicy(method, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function stageDictionaryGeneration({validationLevel, digestListText}) {
  if (location.protocol !== "https:") throw new Error("Dictionary download requires HTTPS");

  let expected;
  switch (validationLevel) {
    case "digest_verified":
      expected = policy("dictionaryDigests", digestListText);
      break;
    case "schema_only":
      break;
    default:
      throw new Error("Invalid dictionary validation level");
  }

  const limit = policy("jsonByteLimit");
  const generationId = await allocateLocalId("generation_id");
  const staging = await opfsDirectory(STAGING_PATH, true);
  const name = String(generationId);
  const directory = await staging.getDirectoryHandle(name, {create: true});
  const files = {};
  try {
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const path = `assets/dict/${key}/${FILENAME}`;
      const response = await fetchBytes(path, {networkOnly: true, limit});
      if (!response.ok) throw new Error(response.error);
      const bytes = response.value;
      const sha256 = await digest(bytes);
      if (expected && sha256 !== expected[key]) throw new Error(`Dictionary SHA-256 mismatch: ${path}`);
      policy("dictionaryText", new TextDecoder("utf-8", {fatal: true}).decode(bytes), extension);

      const target = await directory.getDirectoryHandle(key, {create: true});
      await writeFile(target, FILENAME, bytes);
      const saved = await (await target.getFileHandle(FILENAME)).getFile();
      if (saved.size !== bytes.byteLength || await digest(await saved.arrayBuffer()) !== sha256)
        throw new Error(`Dictionary staging readback failed: ${path}`);
      files[key] = {sha256, sizeBytes: saved.size};
    }
  } catch (error) {
    try {
      await staging.removeEntry(name, {recursive: true});
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message);
    }
    throw error;
  }
  return {generationId, validationLevel, files};
}

async function readVerifiedDictionary(directory, extension, metadata) {
  const source = await directory.getDirectoryHandle(extension);
  const file = await (await source.getFileHandle(FILENAME)).getFile();
  if (file.size !== metadata.sizeBytes)
    throw new Error(`Dictionary generation size mismatch: ${extension}`);
  const bytes = await file.arrayBuffer();
  if (await digest(bytes) !== metadata.sha256)
    throw new Error(`Dictionary generation SHA-256 mismatch: ${extension}`);
  return bytes;
}

async function placeDictionaryGeneration(generation) {
  const name = String(generation.generationId);
  const staging = await opfsDirectory(STAGING_PATH);
  const source = await staging.getDirectoryHandle(name);
  const generations = await opfsDirectory(GENERATIONS_PATH, true);
  // Each call owns a newly allocated IndexedDB ID, including on retry.
  const target = await generations.getDirectoryHandle(name, {create: true});
  try {
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const metadata = generation.files[key];
      const bytes = await readVerifiedDictionary(source, key, metadata);
      const directory = await target.getDirectoryHandle(key, {create: true});
      await writeFile(directory, FILENAME, bytes);
      await readVerifiedDictionary(target, key, metadata);
    }
  } catch (error) {
    try {
      await generations.removeEntry(name, {recursive: true});
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error.message);
    }
    throw error;
  }
  await staging.removeEntry(name, {recursive: true});
}

export async function prepareDictionaryGeneration(options) {
  return withLocks(["reorsg-data-write"], async () => {
    const generation = await stageDictionaryGeneration(options);
    await placeDictionaryGeneration(generation);
    return generation;
  });
}
