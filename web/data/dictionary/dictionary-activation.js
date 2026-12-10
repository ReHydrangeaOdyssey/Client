import {writeAssetBlob} from "../storage/asset-blob.js";
import {assetPolicy, opfsDirectory, writeFile} from "../../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../storage/offline-store.js";
import {verifyAssetWriterStopped} from "../storage/asset-writer-state.js";

import {EXTENSIONS, GENERATIONS_PATH, readVerifiedDictionary} from "./dictionary-generation.js";
import {policy} from "./dictionary-policy.js";
import {ACTIVE_RECORD_FILENAME, readActiveRecord} from "./dictionary-pointer.js";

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
