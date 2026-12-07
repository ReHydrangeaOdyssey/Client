import {assetPolicy, digest, fetchBytes, opfsDirectory, writeFile} from "../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {verifyAssetWriterStopped} from "./asset-writer-state.js";
import {isManagedAssetPath, managedAssetInventory, managedAssetMarker, managedAssetPathKeys} from "./managed-asset-paths.js";
import {assetHash, writeAssetBlob} from "./asset-blob.js";
import {readAssetVerification, recordAssetVerification, restoreAssetVerification} from "./asset-verification.js";
import {validateImportFormat} from "./asset-import-format.js";

const EXTENSIONS = ["png", "jpg", "hca", "usm", "plist", "ExportJson"];
const FILENAME = "assets_dict.json";
const STAGING_PATH = ["cache", "temp", "asset_dictionary"];
const GENERATIONS_PATH = ["assets", "dict", "generations"];
export const ACTIVE_DICTIONARY_PATH = "./assets/dict/active.json";

function policy(method, ...args) {
  const result = assetPolicy(method, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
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

async function readVerifiedDictionary(directory, extension, metadata) {
  const source = await directory.getDirectoryHandle(extension);
  const file = await (await source.getFileHandle(FILENAME)).getFile();
  if (file.size !== metadata.sizeBytes)
    throw Object.assign(new Error(`Dictionary generation size mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
  const bytes = await file.arrayBuffer();
  if (await digest(bytes) !== metadata.sha256)
    throw Object.assign(new Error(`Dictionary generation SHA-256 mismatch: ${extension}`), {name: "DictionaryIntegrityError"});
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
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const generation = await stageDictionaryGeneration(options);
    await placeDictionaryGeneration(generation);
    return generation;
  });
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

async function readActiveRecord(directory) {
  let handle;
  try {
    handle = await directory.getFileHandle("active.json");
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
export async function planStaticDictionaryReplacement(generation, source, entries, {
  confirmRelocation, chooseRelocationGroup, allowOverwrite = false,
} = {}) {
  const directory = await opfsDirectory(["assets", "dict"]);
  const previous = await readActiveRecord(directory);
  if (!previous) throw new Error("使用中の素材辞書が見つかりません。");
  const {record:next, transitions} = await checkedDictionaryReplacement(generation, {
    commitSha:source.commit_sha, releaseTag:source.release_tag,
  }, previous);
  if (!policy("dictionaryMatchesManifest", next, entries)) throw new Error("修正版の素材辞書が目録と一致しません。");
  const obsolete = [];
  const reserved = new Set();
  const handled = new Set();
  const managed = await managedAssetPathKeys();
  const incoming = new Set(entries.map(entry => assetPolicy("assetPathKey", entry.path.slice("./assets/".length)).value));
  for (const [extension, {recheck, removed, added, relocated, relocation_destinations}] of Object.entries(transitions)) {
    const removedPaths = new Set(removed);
    for (const path of [...removed, ...recheck.filter(path => Object.hasOwn(relocated, path))]) {
      const destination = "./assets/" + path;
      if (handled.has(destination)) continue;
      const file = await dictionaryAssetFile(destination);
      if (!file) continue;
      if (isManagedAssetPath(managed, destination) || isManagedAssetPath(incoming, destination)) return null;
      if (Object.hasOwn(relocated, path)) {
        const original_name_key = relocated[path];
        const sha256 = await assetHash(file);
        let evidence = await relocationEvidence(previous, next, extension, destination, file.size, sha256);
        const confirmation = {path:destination, original_name_key,
          candidates:relocation_destinations[original_name_key].map(candidate => "./assets/" + candidate),
          evidence};
        if (!evidence || !confirmRelocation) return {confirmation};
        const sources = evidence.source_paths.map(path => "./assets/" + path);
        if (sources.some(source => isManagedAssetPath(managed, source) ||
            isManagedAssetPath(incoming, source) || handled.has(source)))
          return {confirmation};
        for (const source of sources) {
          if (source === destination) continue;
          if (!await matchesObsoleteFile(await dictionaryAssetFile(source), evidence) ||
              !matchesRelocationSource(await readAssetVerification(source), source, evidence))
            return {confirmation};
        }
        if (evidence.plan.status === "selection_required") {
          const group = await chooseRelocationGroup?.(evidence.original_filename, evidence.plan.groups);
          if (!group || !Object.hasOwn(evidence.plan.groups, group)) return {confirmation};
          evidence = await relocationEvidence(previous, next, extension, destination, file.size, sha256, group);
        }
        if (evidence?.plan.status !== "matched") return {confirmation};
        const targets = evidence.plan.paths.map(path => "./assets/" + path);
        const targetSet = new Set(targets);
        const sourceSet = new Set(sources);
        if (sources.some(source => !targetSet.has(source) && !removedPaths.has(relativeAssetPath(source))))
          return {confirmation};
        const sourceKeys = new Set(evidence.source_paths.map(path => policy("assetPathKey", path)));
        for (const target of targets) {
          if (reserved.has(target) ||
              (!sourceSet.has(target) && sourceKeys.has(policy("assetPathKey", relativeAssetPath(target)))) ||
              isManagedAssetPath(managed, target) || isManagedAssetPath(incoming, target)) return {confirmation};
        }
        const existing = await relocationTargetSnapshots(targets, extension);
        if (!existing) return {confirmation};
        const overwrites = targets.filter(path => existing[path] && existing[path].sha256 !== sha256);
        if (overwrites.length && !allowOverwrite) return {confirmation};
        await validateImportFormat(file, extension);
        if (!await confirmRelocation({...confirmation, evidence, sources, targets, overwrites, existing})) return {confirmation};
        for (const target of targets) reserved.add(target);
        const retainSource = targetSet.has(destination);
        for (const source of sources) {
          handled.add(source);
          if (source !== destination && targetSet.has(source)) continue;
          const entry = {path:source, size_bytes:evidence.size_bytes, sha256:evidence.sha256};
          obsolete.push(source === destination ? {...entry,
            relocation:{sources, targets, existing, retain_source:retainSource, group:evidence.plan.group ?? null,
              original_filename:evidence.original_filename, approved_at:Date.now()}}
            : {...entry, relocation_source:destination});
        }
        continue;
      }
      obsolete.push({path:destination, size_bytes:file.size, sha256:await assetHash(file)});
    }
    for (const path of [...recheck, ...added])
      if (!reserved.has("./assets/" + path) && await dictionaryAssetFile("./assets/" + path)) return null;
  }
  return {previous, next, obsolete};
}

async function relocationTargetSnapshots(targets, extension) {
  const existing = {};
  for (const path of targets) {
    const file = await dictionaryAssetFile(path);
    const receipt = await readAssetVerification(path) ?? null;
    if (!file) {
      if (receipt) return null;
      continue;
    }
    const snapshot = {size_bytes:file.size, sha256:await assetHash(file), receipt};
    if (!validRelocationTargetSnapshot(path, snapshot)) return null;
    await validateImportFormat(file, extension);
    existing[path] = snapshot;
  }
  return existing;
}

function validRelocationTargetSnapshot(path, snapshot) {
  if (!snapshot || !Number.isSafeInteger(snapshot.size_bytes) || snapshot.size_bytes <= 0 ||
      !/^[a-f0-9]{64}$/.test(snapshot.sha256)) return false;
  const {receipt} = snapshot;
  return receipt === null || (receipt?.schema_version === 1 && receipt.path === path &&
    receipt.sha256 === snapshot.sha256 && receipt.size_bytes === snapshot.size_bytes &&
    Number.isSafeInteger(receipt.import_id) && receipt.import_id > 0 &&
    Number.isSafeInteger(receipt.dictionary_generation_id) && receipt.dictionary_generation_id > 0 &&
    Number.isSafeInteger(receipt.approved_at) && receipt.approved_at >= 0 &&
    typeof receipt.original_filename === "string" &&
    (receipt.candidate_group_sha256 === null || /^[a-f0-9]{64}$/.test(receipt.candidate_group_sha256)));
}

function relativeAssetPath(path) {
  return path.slice("./assets/".length);
}

function matchesRelocationSource(record, path, evidence) {
  return record?.schema_version === 1 && record.path === path &&
    record.import_id === evidence.import_id && record.original_filename === evidence.original_filename &&
    record.candidate_group_sha256 === evidence.source_group &&
    record.size_bytes === evidence.size_bytes && record.sha256 === evidence.sha256;
}

async function relocationEvidence(previous, next, extension, path, size, sha256, group = null, snapshotReceipt) {
  const receipt = snapshotReceipt === undefined ? await readAssetVerification(path) : snapshotReceipt;
  if (!receipt) return null;
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const text = async record => {
    const directory = await opfsDirectory([...GENERATIONS_PATH, String(record.generation_id)]);
    const {sha256, size_bytes} = record.files[extension];
    return decoder.decode(await readVerifiedDictionary(directory, extension, {sha256, sizeBytes:size_bytes}));
  };
  return policy("dictionaryRelocationEvidence", await text(previous), await text(next), receipt,
    path, size, sha256, group);
}

async function dictionaryAssetFile(path) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  try {
    const parent = await opfsDirectory(parts);
    return await (await parent.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

function obsoleteBackupPath(id, path) {
  return `./cache/obsolete_assets/${id}/` + path.slice("./assets/".length);
}

export async function dictionaryObsoletePaths(replacement, id, requireAbsent = false) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("素材退避の操作IDが不正です。");
  const obsolete = replacement.obsolete ?? [];
  if (obsolete.length === 0) return [];
  const previous = policy("dictionaryGeneration", JSON.stringify(replacement.previous));
  const next = policy("dictionaryGeneration", JSON.stringify(replacement.next));
  const files = Object.fromEntries(Object.entries(next.files).map(([extension, file]) =>
    [extension, {sha256:file.sha256, sizeBytes:file.size_bytes}]));
  const checked = await checkedDictionaryReplacement({
    generationId:next.generation_id, validationLevel:next.validation_level, files,
  }, {commitSha:next.commit_sha, releaseTag:next.release_tag}, previous);
  const targets = obsolete.flatMap(entry => entry.relocation?.targets ?? []);
  const retired = obsolete.filter(entry => !entry.relocation?.retain_source);
  const paths = policy("assetOperationDestinations", [...retired.map(entry => entry.path), ...targets]);
  const backups = retired.map(entry => obsoleteBackupPath(id, entry.path));
  const managed = await managedAssetPathKeys();
  const byPath = new Map(obsolete.map(entry => [entry.path, entry]));
  const removedByExtension = new Map(Object.entries(checked.transitions)
    .map(([extension, transition]) => [extension, new Set(transition.removed)]));
  const sourceSets = new Map(obsolete.filter(entry => Array.isArray(entry.relocation?.sources))
    .map(entry => [entry.path, new Set(entry.relocation.sources)]));
  if (paths.some(path => isManagedAssetPath(managed, path)) ||
      obsolete.some(entry => !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size_bytes) || entry.size_bytes < 0))
    throw new Error("素材退避の対象が不正です。");
  for (const entry of obsolete) {
    const extension = entry.path.split(".").at(-1).toLowerCase();
    const relative = entry.path.slice("./assets/".length);
    const transition = checked.transitions[extension];
    const retainedSource = entry.relocation?.retain_source === true;
    if ((retainedSource ? !transition?.recheck.includes(relative) : !removedByExtension.get(extension)?.has(relative)) ||
        Boolean(entry.relocation || entry.relocation_source) !== Object.hasOwn(transition.relocated, relative) ||
        (entry.relocation_source && (entry.relocation || !sourceSets.get(entry.relocation_source)?.has(entry.path))))
      throw new Error("素材退避の対象が新旧の辞書と一致しません。");
    if (entry.relocation) {
      const {sources, targets: savedTargets, existing, group, original_filename, approved_at} = entry.relocation;
      if (retainedSource !== savedTargets.includes(entry.path)) throw new Error("素材の再配置元が不正です。");
      const evidence = await relocationEvidence(previous, next, extension, entry.path, entry.size_bytes, entry.sha256, group,
        retainedSource ? existing?.[entry.path]?.receipt ?? null : undefined);
      if (!evidence || evidence.original_filename !== original_filename ||
          evidence.plan.status !== "matched" || (evidence.plan.group ?? null) !== group ||
          JSON.stringify(savedTargets) !== JSON.stringify(evidence.plan.paths.map(path => "./assets/" + path)) ||
          JSON.stringify(sources) !== JSON.stringify(evidence.source_paths.map(path => "./assets/" + path)) ||
          !Number.isSafeInteger(approved_at) || approved_at < 0)
        throw new Error("素材の再配置記録を確認できません。");
      if (!existing || Array.isArray(existing) || typeof existing !== "object" ||
          Object.entries(existing).some(([path, snapshot]) => !savedTargets.includes(path) ||
            !validRelocationTargetSnapshot(path, snapshot)))
        throw new Error("素材の上書き記録が不正です。");
      const targetSet = new Set(savedTargets);
      for (const target of savedTargets) {
        const snapshot = existing[target];
        if (snapshot && snapshot.sha256 !== entry.sha256) backups.push(obsoleteBackupPath(id, target));
        if (requireAbsent) await verifyRelocationTarget(target, snapshot);
      }
      for (const source of sources) {
        if (source === entry.path && !retainedSource) continue;
        if (targetSet.has(source)) {
          const snapshot = existing[source];
          if (!snapshot || snapshot.size_bytes !== entry.size_bytes || snapshot.sha256 !== entry.sha256 ||
              !matchesRelocationSource(snapshot.receipt, source, evidence))
            throw new Error("保持する複製先が旧辞書・取込記録と一致しません。");
          continue;
        }
        const member = byPath.get(source);
        if (member?.relocation_source !== entry.path || member.size_bytes !== entry.size_bytes ||
            member.sha256 !== entry.sha256 ||
            !matchesRelocationSource(await readAssetVerification(source), source, evidence))
          throw new Error("素材の複製先が旧辞書・取込記録と一致しません。");
      }
    }
  }
  if (requireAbsent) {
    for (const path of backups)
      if (await dictionaryAssetFile(path)) throw new Error("素材の退避先が既に使用されています: " + path);
  }
  return [...paths, ...backups];
}

async function verifyRelocationTarget(target, snapshot) {
  const file = await dictionaryAssetFile(target);
  const receipt = await readAssetVerification(target) ?? null;
  if (JSON.stringify(receipt) !== JSON.stringify(snapshot?.receipt ?? null) ||
      (snapshot ? !await matchesObsoleteFile(file, snapshot) : Boolean(file)))
    throw new Error("確認後に素材の再配置先が変更されています: " + target);
  return file;
}

async function applyDictionaryRelocation(entry, id, generation, backup, action) {
  const previous = await readAssetVerification(entry.path);
  const {targets, existing, group, original_filename, approved_at} = entry.relocation;
  if (action === "archive") {
    for (const target of targets) {
      const snapshot = existing[target];
      const displaced = await verifyRelocationTarget(target, snapshot);
      if (snapshot?.sha256 === entry.sha256) continue;
      if (snapshot) await storeObsoleteFile(obsoleteBackupPath(id, target), displaced, snapshot);
      await storeObsoleteFile(target, backup, entry);
    }
    await recordAssetVerification({
      import_id:previous.import_id, original_filename, dictionary_generation_id:generation,
      candidate_group_sha256:group, approved_at,
    }, targets.map(target => ({destination_path:target,new_sha256:entry.sha256,new_size_bytes:entry.size_bytes})));
    return;
  }
  for (const target of targets)
    await applyDictionaryRelocationTarget(entry, id, target, generation, action, previous.import_id);
  if (action === "restore") await restoreAssetVerification(targets, existing);
}

async function applyDictionaryRelocationTarget(entry, id, target, generation, action, importId) {
  const {existing, group, original_filename, approved_at} = entry.relocation;
  const snapshot = existing[target];
  const file = await dictionaryAssetFile(target);
  const record = await readAssetVerification(target) ?? null;
  const matchesRecord = record?.schema_version === 1 && record.path === target &&
    record.sha256 === entry.sha256 && record.size_bytes === entry.size_bytes &&
    record.import_id === importId && record.original_filename === original_filename &&
    record.dictionary_generation_id === generation && record.candidate_group_sha256 === group &&
    record.approved_at === approved_at;
  if (action === "restore") {
    if (!matchesRecord && JSON.stringify(record) !== JSON.stringify(snapshot?.receipt ?? null))
      throw new Error("再配置先の取込記録が変更されています: " + target);
    await restoreDictionaryRelocationTarget(entry, id, target, file, snapshot);
  } else if (!matchesRecord || !await matchesObsoleteFile(file, entry)) {
    throw new Error("再配置した素材を確認できません: " + target);
  } else if (snapshot && snapshot.sha256 !== entry.sha256 &&
      !await matchesObsoleteFile(await dictionaryAssetFile(obsoleteBackupPath(id, target)), snapshot)) {
    throw new Error("上書き前の素材の退避先を確認できません: " + target);
  }
}

async function restoreDictionaryRelocationTarget(entry, id, target, file, snapshot) {
  if (!snapshot) {
    if (!file) return;
    if (file.size !== 0 && !await matchesObsoleteFile(file, entry))
      throw new Error("再配置先の素材が変更されています: " + target);
    await removeObsoleteFile(target);
    return;
  }
  if (snapshot.sha256 === entry.sha256) {
    if (!await matchesObsoleteFile(file, snapshot)) throw new Error("保持した素材を確認できません: " + target);
    return;
  }
  const backupPath = obsoleteBackupPath(id, target);
  const backup = await dictionaryAssetFile(backupPath);
  if (!await matchesObsoleteFile(file, snapshot)) {
    if (!await matchesObsoleteFile(backup, snapshot) || (file && !await matchesObsoleteFile(file, entry)))
      throw new Error("上書きした素材を復元できません: " + target);
    await storeObsoleteFile(target, backup, snapshot);
  }
  if (backup) await removeObsoleteFile(backupPath);
}

async function matchesObsoleteFile(file, entry) {
  return file && file.size === entry.size_bytes && await assetHash(file) === entry.sha256;
}

async function storeObsoleteFile(path, file, entry) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  const parent = await opfsDirectory(parts, true);
  const {handle} = await writeAssetBlob(parent, name, file, undefined, entry.sha256);
  if (!await matchesObsoleteFile(await handle.getFile(), entry))
    throw new Error("素材退避の読戻しに失敗しました: " + path);
}

async function removeObsoleteFile(path) {
  const parts = path.slice(2).split("/");
  const name = parts.pop();
  await (await opfsDirectory(parts)).removeEntry(name);
}

// The static publisher validates the journal paths and holds a writer ticket for both copies.
export async function applyDictionaryObsoleteFiles(replacement, id, action) {
  for (const entry of replacement.obsolete ?? []) {
    if (entry.relocation?.retain_source) {
      const file = await dictionaryAssetFile(entry.path);
      if (!await matchesObsoleteFile(file, entry)) throw new Error("保持する素材が変更されています: " + entry.path);
      await applyDictionaryRelocation(entry, id, replacement.next.generation_id, file, action);
      continue;
    }
    const backupPath = obsoleteBackupPath(id, entry.path);
    const current = await dictionaryAssetFile(entry.path);
    const backup = await dictionaryAssetFile(backupPath);
    if (action === "verify") {
      if (current || !await matchesObsoleteFile(backup, entry))
        throw new Error("確定した退避素材を確認できません: " + entry.path);
      if (entry.relocation) await applyDictionaryRelocation(entry, id, replacement.next.generation_id, backup, action);
    } else if (action === "restore") {
      if (!current) {
        if (!await matchesObsoleteFile(backup, entry)) throw new Error("退避素材を復元できません: " + entry.path);
        await storeObsoleteFile(entry.path, backup, entry);
      } else if (!await matchesObsoleteFile(current, entry)) {
        throw new Error("復元先の素材が変更されています: " + entry.path);
      }
      if (entry.relocation) await applyDictionaryRelocation(entry, id, replacement.next.generation_id, backup, action);
      if (backup) await removeObsoleteFile(backupPath);
    } else if (action === "archive") {
      if (backup || !await matchesObsoleteFile(current, entry)) throw new Error("退避対象が変更されています: " + entry.path);
      await storeObsoleteFile(backupPath, current, entry);
      if (entry.relocation) {
        const copied = await dictionaryAssetFile(backupPath);
        await applyDictionaryRelocation(entry, id, replacement.next.generation_id, copied, action);
      }
      await removeObsoleteFile(entry.path);
    } else {
      throw new Error("素材退避の操作が不正です。");
    }
  }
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
  await writeAssetBlob(directory, "active.json", new Blob([target]));
  if (JSON.stringify(await readActiveRecord(directory)) !== target)
    throw new Error("切り替えた素材辞書の読戻しに失敗しました。");
}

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
      const target = await generation.getDirectoryHandle(key, {create: true});
      await writeFile(target, FILENAME, bytes);
      await readVerifiedDictionary(generation, key, metadata);
    }
    return true;
  });
}

async function checkedDictionaryReplacement(generation, {commitSha, releaseTag}, active) {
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
      transitions[key] = policy("dictionaryTransition", decoder.decode(previousBytes), text, extension);
    } else {
      policy("dictionaryText", text, extension);
    }
    files[key] = {sha256: metadata.sha256, size_bytes: metadata.sizeBytes};
  }
  const record = {
    generation_id: generation.generationId, active_revision: revision,
    commit_sha: commitSha, release_tag: releaseTag,
    validation_level: generation.validationLevel, files,
  };
  return {record:policy("dictionaryGeneration", JSON.stringify(record)), transitions};
}

export async function activateDictionaryGeneration(generation, {
  commitSha, releaseTag, baseActiveRevision, prepareActivation,
}) {
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    await verifyAssetWriterStopped();
    const dictionary = await opfsDirectory(["assets", "dict"]);
    const active = await readActiveRecord(dictionary);
    if ((active?.active_revision ?? null) !== baseActiveRevision) throw new Error("Dictionary active revision changed");
    if (active && typeof prepareActivation !== "function")
      throw new Error("Dictionary replacement requires Scene validation");
    const {record, transitions} = await checkedDictionaryReplacement(generation, {commitSha, releaseTag}, active);
    // On first installation there is no displayed Scene or existing generation to replace.
    if (prepareActivation) await prepareActivation(record, transitions);
    await writeFile(dictionary, "active.json", JSON.stringify(record));
    return record;
  });
}
