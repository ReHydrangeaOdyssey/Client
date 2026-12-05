import {assetPolicy, digest, fetchBytes, opfsDirectory, writeFile} from "../shared/io.js";
import {allocateLocalId} from "./offline-store.js";

const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
const FILENAME = "assets_dict.json";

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
  const staging = await opfsDirectory(["cache", "temp", "asset_dictionary"], true);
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
