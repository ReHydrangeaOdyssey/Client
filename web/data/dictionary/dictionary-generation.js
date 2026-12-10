import {writeAssetBlob} from "../storage/asset-blob.js";
import {assetPolicy, digest, fetchBytes, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "../storage/offline-store.js";
import {verifyAssetWriterStopped} from "../storage/asset-writer-state.js";
import {managedAssetInventory, managedAssetMarker} from "../managed-assets/managed-asset-paths.js";
import {selectedClientBuild} from "../client-build/client-build-storage.js";

const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
const FILENAME = "assets_dict.json";
const ACTIVE_RECORD_FILENAME = "active.json";
const STAGING_PATH = ["cache", "temp", "asset_dictionary"];
export const GENERATIONS_PATH = ["assets", "dict", "generations"];
export const ACTIVE_DICTIONARY_PATH = "./assets/dict/active.json";

export function policy(method, ...args) {
  const result = assetPolicy(method, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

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

async function downloadDictionary(path, limit, signal) {
  if (location.protocol !== "https:") throw new Error("Dictionary download requires HTTPS");
  const options = {networkOnly: true, limit, signal};
  let response = await fetchBytes(path, options);
  signal?.throwIfAborted();
  if (!response.ok && !response.diagnostic && ["network", "missing"].includes(response.kind)) {
    response = await fetchBytes(path, options);
    signal?.throwIfAborted();
  }
  if (!response.ok) throw new Error(`素材辞書を取得できません: ${path}（${response.error}）`);
  return response.value;
}

export async function stageDictionaryGeneration({validationLevel, digestListText, signal, onProgress = () => {},
  readSource = downloadDictionary}) {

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
      signal?.throwIfAborted();
      const bytes = await readSource(path, limit, signal);
      const sha256 = await digest(bytes);
      if (expected && sha256 !== expected[key]) throw new Error(`Dictionary SHA-256 mismatch: ${path}`);
      policy("dictionaryText", new TextDecoder("utf-8", {fatal: true}).decode(bytes), extension);

      const target = await directory.getDirectoryHandle(key, {create: true});
      await writeFile(target, FILENAME, bytes);
      const saved = await (await target.getFileHandle(FILENAME)).getFile();
      if (saved.size !== bytes.byteLength || await digest(await saved.arrayBuffer()) !== sha256)
        throw new Error(`Dictionary staging readback failed: ${path}`);
      files[key] = {sha256, sizeBytes: saved.size};
      onProgress("素材辞書を取得・検証中", Object.keys(files).length, EXTENSIONS.length);
      signal?.throwIfAborted();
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

async function writeVerifiedDictionary(generation, key, bytes, metadata) {
  const directory = await generation.getDirectoryHandle(key, {create: true});
  await writeFile(directory, FILENAME, bytes);
  await readVerifiedDictionary(generation, key, metadata);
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
      await writeVerifiedDictionary(target, key, bytes, metadata);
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
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const generation = await stageDictionaryGeneration(options);
    await placeDictionaryGeneration(generation);
    return generation;
  });
}

export async function prepareVersionedDictionary(options) {
  await verifyAssetWriterStopped();
  const generation = await stageDictionaryGeneration(options);
  await placeDictionaryGeneration(generation);
  return generation;
}

export async function prepareDictionaryFromRevision(marker) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const inventory = await managedAssetInventory(marker);
    if (await activeDictionaryMatchesManifest(inventory.entries)) return null;
    const entries = new Map(inventory.entries.filter(entry => entry.kind === "asset_dictionary")
      .map(entry => [entry.path.slice(2), entry]));
    const markerName = "staged-dictionary.json";
    const existing = await managedAssetMarker(inventory.directory, markerName);
    if (existing && await dictionaryRevisionIntact(existing, entries)) return existing;
    const digestListText = JSON.stringify({files:[...entries.values()].map(entry => ({
      path:entry.path.slice("./assets/dict/".length), sha256:entry.sha256,
    }))});
    const generation = await stageDictionaryGeneration({validationLevel:"digest_verified", digestListText,
      async readSource(path, limit) {
        const entry = entries.get(path);
        if (!entry || entry.size_bytes > limit) throw new Error("辞書目録を確認できません: " + path);
        const file = await (await inventory.directory.getFileHandle(entry.sha256)).getFile();
        if (file.size !== entry.size_bytes) throw new Error("一時保存した辞書のサイズが一致しません: " + path);
        return file.arrayBuffer();
      }});
    await placeDictionaryGeneration(generation);
    await writeFile(inventory.directory, markerName, JSON.stringify(generation));
    return generation;
  });
}

async function dictionaryRevisionIntact(generation, entries) {
  if (!Number.isSafeInteger(generation.generationId) || generation.generationId < 1 ||
      generation.validationLevel !== "digest_verified") return false;
  try {
    const directory = await opfsDirectory([...GENERATIONS_PATH, String(generation.generationId)]);
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const entry = entries.get(`assets/dict/${key}/${FILENAME}`);
      const file = generation.files?.[key];
      if (!entry || file?.sha256 !== entry.sha256 || file?.sizeBytes !== entry.size_bytes) return false;
      await readVerifiedDictionary(directory, key, file);
    }
    return true;
  } catch (error) {
    if (error.name === "NotFoundError" || error.name === "DictionaryIntegrityError") return false;
    throw error;
  }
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

export async function activeDictionaryMatchesManifest(entries) {
  let directory;
  try {
    directory = await opfsDirectory(["assets", "dict"]);
  } catch (error) {
    if (error.name === "NotFoundError") return true;
    throw error;
  }
  const active = await readActiveRecord(directory);
  return active === null || policy("dictionaryMatchesManifest", active, entries);
}

// The static publisher holds both asset locks while checking and using this plan.
export async function repairActiveDictionaryGeneration() {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    let dictionary;
    try {
      dictionary = await opfsDirectory(["assets", "dict"]);
    } catch (error) {
      if (error.name === "NotFoundError") return false;
      throw error;
    }
    const active = await readActiveRecord(dictionary);
    if (!active) return false;
    const generation = await opfsDirectory([...GENERATIONS_PATH, String(active.generation_id)], true);
    for (const extension of EXTENSIONS) {
      const key = extension.toLowerCase();
      const {sha256, size_bytes: sizeBytes} = active.files[key];
      const metadata = {sha256, sizeBytes};
      try {
        await readVerifiedDictionary(generation, key, metadata);
        continue;
      } catch (error) {
        if (!["NotFoundError", "DictionaryIntegrityError"].includes(error.name)) throw error;
      }
      const path = `assets/dict/${key}/${FILENAME}`;
      const bytes = await downloadDictionary(path, sizeBytes);
      if (bytes.byteLength !== sizeBytes || await digest(bytes) !== sha256)
        throw new Error(`有効な辞書世代と配布ファイルが一致しません: ${path}`);
      policy("dictionaryText", new TextDecoder("utf-8", {fatal: true}).decode(bytes), extension);
      await writeVerifiedDictionary(generation, key, bytes, metadata);
    }
    return true;
  });
}

export async function checkedDictionaryReplacement(generation, {commitSha, releaseTag, release}, active,
  {legacyRecovery = false} = {}) {
  if (!assetPolicy("source", {schema_version: 2, commit_sha: commitSha, release_tag: releaseTag}).ok)
    throw new Error("Invalid dictionary release identity");
  if (!Number.isSafeInteger(generation.generationId) || generation.generationId < 1
      || !["schema_only", "digest_verified"].includes(generation.validationLevel))
    throw new Error("Invalid dictionary generation");
  const currentRevision = active?.active_revision ?? null;
  // Active revision advances once per successful publication.
  const revision = (currentRevision ?? 0) + 1;
  if (!Number.isSafeInteger(revision)) throw new Error("Dictionary active revision exhausted");
  const directory = await opfsDirectory([...GENERATIONS_PATH, String(generation.generationId)]);
  const previous = active && await opfsDirectory([...GENERATIONS_PATH, String(active.generation_id)]);
  const files = {};
  const transitions = {};
  const decoder = new TextDecoder("utf-8", {fatal:true});
  for (const extension of EXTENSIONS) {
    const key = extension.toLowerCase();
    const metadata = generation.files[key];
    const bytes = await readVerifiedDictionary(directory, key, metadata);
    const text = decoder.decode(bytes);
    if (previous) {
      const old = active.files[key];
      const previousBytes = await readVerifiedDictionary(previous, key, {sha256:old.sha256,sizeBytes:old.size_bytes});
      if (legacyRecovery) {
        transitions[key] = policy("dictionaryTransition", decoder.decode(previousBytes), text, extension);
      }
    }
    if (!legacyRecovery || !previous) policy("dictionaryText", text, extension);
    files[key] = {sha256: metadata.sha256, size_bytes: metadata.sizeBytes};
  }
  const record = {
    generation_id: generation.generationId, active_revision: revision,
    commit_sha: commitSha, release_tag: releaseTag,
    validation_level: generation.validationLevel, files,
  };
  if (release) Object.assign(record, {
    dictionary_version:release.version, dictionary_schema_version:release.schema, manifest_sha256:release.hash,
  });
  return {record:policy("dictionaryGeneration", JSON.stringify(record)), transitions};
}

export async function activateDictionaryGeneration(generation, {
  commitSha, releaseTag, release, baseActiveRevision, prepareActivation,
}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const dictionary = await opfsDirectory(["assets", "dict"]);
    const active = await readActiveRecord(dictionary);
    if ((active?.active_revision ?? null) !== baseActiveRevision) throw new Error("Dictionary active revision changed");
    if (active && typeof prepareActivation !== "function")
      throw new Error("Dictionary replacement requires Scene validation");
    const {record} = await checkedDictionaryReplacement(generation, {commitSha, releaseTag, release}, active);
    // On first installation there is no displayed Scene or existing generation to replace.
    if (prepareActivation) await prepareActivation(record);
    await writeFile(dictionary, ACTIVE_RECORD_FILENAME, JSON.stringify(record));
    return record;
  });
}

// The static update journal and writer ticket protect this compare-and-set.
export async function switchStaticDictionary(replacement, useNext, verifyOnly = false) {
  const previous = policy("dictionaryGeneration", JSON.stringify(replacement.previous));
  const next = policy("dictionaryGeneration", JSON.stringify(replacement.next));
  if (next.active_revision !== previous.active_revision + 1 || next.generation_id === previous.generation_id)
    throw new Error("素材辞書の切り替え記録が不正です。");
  const directory = await opfsDirectory(["assets", "dict"]);
  const active = JSON.stringify(await readActiveRecord(directory));
  const target = JSON.stringify(useNext ? next : previous);
  if (active === target) return;
  if (verifyOnly || active !== JSON.stringify(useNext ? previous : next))
    throw new Error("使用中の素材辞書が切り替え記録と一致しません。");
  await writeAssetBlob(directory, ACTIVE_RECORD_FILENAME, new Blob([target]));
  if (JSON.stringify(await readActiveRecord(directory)) !== target)
    throw new Error("切り替えた素材辞書の読戻しに失敗しました。");
}
