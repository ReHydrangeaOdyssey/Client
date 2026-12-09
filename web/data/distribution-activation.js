import {corruptData, invalidPublishedData} from "./data-validation.js";
import {distributionBaseUrl} from "../shared/distribution-url.js";
import {GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "./asset-source.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {assetPolicy, boundary, fail, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {cacheDistributionManifest, cacheFile, cacheStaticFile, readActiveCacheName, readVerifiedScene, staticInventory,
  storeCachedStaticFile, writeStaticJournalStage} from "./distribution-files.js";
import {recoverStaticRevision, staticChanges} from "./distribution-recovery.js";
import {requestActivation} from "./distribution-worker.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {questBlocksDataSwitch} from "../quest/quest-storage.js";
import {assetPreferences} from "./asset-preferences.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {ACTIVE_DICTIONARY_PATH, activeDictionaryMatchesManifest, applyDictionaryObsoleteFiles, dictionaryObsoletePaths,
  planStaticDictionaryReplacement, switchStaticDictionary} from "./dictionary-staging.js";
import {activeCacheKey, staticUpdateJournalKey, activeCacheName, revisionPattern, stagingPrefix, staticPrefix,
  staticManifestPath} from "./distribution-cache-names.js";


export async function activateStagedDistribution(version, clientBuildId, dictionaryCandidate = null) {
  const result = await boundary(() => withLocks([...ASSET_STORAGE_WRITE_LOCKS, "reorsg-quest-run"], async () => {
    if (await questBlocksDataSwitch()) return {...fail("クエストの再開データや未確認の報酬があるため、配布データの切り替えを保留しています。"), kind:"deferred"};
    return publishStagedDistribution(version, clientBuildId, dictionaryCandidate);
  }));
  return result.ok ? result.value : result;
}

async function planDistributionDictionary(staging, files, baseUrl, candidate) {
  const manifest = files.get(GAME_ASSETS_MANIFEST_PATH);
  if (!manifest) return ok(null);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const bytes = await cacheFile(staging, manifest, baseUrl);
  const metadata = JSON.parse(rustCore().validate_game_assets_manifest(decoder.decode(bytes)));
  if (!metadata.ok) return invalidPublishedData("game_assets", manifest.path, metadata.error);
  if (await activeDictionaryMatchesManifest(metadata.value.files)) return ok(null);
  if (candidate) {
    const sourceBytes = await cacheFile(staging, files.get(GAME_ASSETS_SOURCE_PATH), baseUrl);
    const source = assetPolicy("sourceText", decoder.decode(sourceBytes));
    if (!source.ok) return invalidPublishedData("game_assets", GAME_ASSETS_SOURCE_PATH, source.error);
    const preferences = await assetPreferences();
    const replacement = await planStaticDictionaryReplacement(candidate.generation, source.value, metadata.value.files,
      {...candidate, allowOverwrite:preferences.allow_user_asset_override === true});
    if (replacement?.confirmation) {
      const {path, original_name_key, candidates, evidence} = replacement.confirmation;
      return {...fail("保存済み素材の保存先が変わります。変更先を確認するまで修正版の適用を保留します。"),
        kind:"deferred", code:"ASSET_DICTIONARY_RELOCATION_REQUIRED", path,
        diagnostic:{dictionary_name:original_name_key, candidate_paths:candidates,
          verified_original_name:evidence?.original_filename ?? null,
          validated_paths:evidence?.plan.status === "matched"
            ? evidence.plan.paths.map(path => "./assets/" + path) : null}};
    }
    if (replacement) {
      const scene = await readVerifiedScene(staging, files, baseUrl, "title");
      if (!scene.ok) return scene;
      if (replacement.obsolete.some(entry => entry.relocation))
        return ok({replacement, relocatedTitle:scene.value});
      const validated = await candidate.validateTitle(scene.value, replacement.next);
      return validated.ok ? ok({replacement}) : validated;
    }
  }
  return {...fail("修正版の素材辞書で保存済み素材の確認が必要です。"),
    kind:"deferred", code:"ASSET_DICTIONARY_REVISION_MISMATCH"};
}

async function prepareActivationCache(staging, next, version, baseUrl) {
  const cache = await caches.open(staticPrefix + version);
  for (const entry of next.files.values()) {
    const bytes = await cacheFile(staging, entry, baseUrl);
    await cacheStaticFile(cache, new URL("./" + entry.path, baseUrl), bytes, entry.content_type);
  }
  await cacheDistributionManifest(cache, new URL("./" + staticManifestPath, baseUrl), next.bytes, version);
  return cache;
}

async function publishStagedDistribution(version, clientBuildId, dictionaryCandidate) {
  if (!revisionPattern.test(version)) return fail("起動データの識別情報が不正です。");
  const baseUrl = distributionBaseUrl();
  const control = await caches.open(activeCacheName);
  await recoverStaticRevision(control, baseUrl);
  await requireSettledAssetOperations();
  const oldName = await readActiveCacheName(control, new URL(activeCacheKey, baseUrl));
  if (!oldName?.startsWith(staticPrefix)) return fail("使用中の起動データが見つかりません。");
  if (oldName === staticPrefix + version) return ok(null);
  const staging = await caches.open(stagingPrefix + version);
  const next = await staticInventory(staging, version, baseUrl);
  const html = await cacheFile(staging, next.files.get("index.html"), baseUrl);
  const document = new DOMParser().parseFromString(new TextDecoder("utf-8", {fatal:true}).decode(html), "text/html");
  if (document.querySelector('meta[name="client-build-id"]')?.content !== String(clientBuildId))
    return corruptData("manifest", "index.html", "client_build_id_mismatch");
  const dictionary = await planDistributionDictionary(staging, next.files, baseUrl, dictionaryCandidate);
  if (!dictionary.ok) return dictionary;
  const oldCache = await caches.open(oldName);
  const previous = await staticInventory(oldCache, oldName.slice(staticPrefix.length), baseUrl);
  const replacement = await staticChanges(previous.files, next.files);
  for (const path of replacement.replaced) await cacheFile(oldCache, previous.files.get(path), baseUrl);
  const cache = await prepareActivationCache(staging, next, version, baseUrl);
  const operationId = await allocateLocalId("operation_id");
  const journalUrl = new URL(staticUpdateJournalKey, baseUrl);
  const journal = {operation_id:operationId, target_identity:{unit:"client", version}, base_active_revision:oldName,
    manifest_path:staticManifestPath, manifest_sha256:version, replacement,
    ...(dictionary.value && {dictionary:dictionary.value.replacement})};
  const entries = [...replacement.created, ...replacement.replaced].map(path => next.files.get(path));
  const destinations = entries.map(entry => "./" + entry.parts.join("/"));
  if (journal.dictionary)
    destinations.push(ACTIVE_DICTIONARY_PATH, ...await dictionaryObsoletePaths(journal.dictionary, operationId, true));
  await writeStaticJournalStage(control, journalUrl, journal, "staging");
  let invalidTitle;
  try {
    await trackDestinationWrites(operationId, destinations, async () => {
      for (const entry of entries) await storeCachedStaticFile(cache, entry, baseUrl);
      if (journal.dictionary) {
        await applyDictionaryObsoleteFiles(journal.dictionary, operationId, "archive");
        if (dictionary.value.relocatedTitle) {
          const validated = await dictionaryCandidate.validateTitle(dictionary.value.relocatedTitle, journal.dictionary.next);
          if (!validated.ok) {
            invalidTitle = validated;
            throw new Error(validated.error);
          }
        }
        await switchStaticDictionary(journal.dictionary, true);
      }
    });
    await writeStaticJournalStage(control, journalUrl, journal, "verified");
    const worker = (await navigator.serviceWorker.ready).active;
    if (!worker) throw new Error("オフライン起動の更新を確定できませんでした。");
    const activated = await requestActivation(worker, version, operationId, true);
    if (activated === null) return fail("起動データの切り替え結果を確認できません。再起動時に確認します。");
    if (!activated) throw new Error("オフライン起動の更新を確定できませんでした。");
  } catch (error) {
    await recoverStaticRevision(control, baseUrl);
    if (invalidTitle) return invalidTitle;
    throw error;
  }
  await writeStaticJournalStage(control, journalUrl, journal, "committed");
  return ok(null);
}
