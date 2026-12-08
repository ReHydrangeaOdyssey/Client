import {corruptData, invalidPublishedData} from "./data-validation.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, withLocks} from "./offline-store.js";
import {assetPolicy, boundary, fail, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {cacheFile, readVerifiedScene, staticInventory, storeStaticFile} from "./distribution-files.js";
import {recoverStaticRevision, revisionPattern, staticChanges, staticPrefix} from "./distribution-recovery.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {questBlocksDataSwitch} from "../quest/quest-storage.js";
import {assetPreferences, requireSettledAssetOperations} from "./asset-operation-recovery.js";
import {ACTIVE_DICTIONARY_PATH, activeDictionaryMatchesManifest, applyDictionaryObsoleteFiles, dictionaryObsoletePaths,
  planStaticDictionaryReplacement, switchStaticDictionary} from "./dictionary-staging.js";

const stagingPrefix = "reorsg-staging-";

export async function activateStagedDistribution(version, clientBuildId, dictionaryCandidate = null) {
  const result = await boundary(() => withLocks([...ASSET_STORAGE_WRITE_LOCKS, "reorsg-quest-run"], async () => {
    if (await questBlocksDataSwitch()) return {...fail("クエストの再開データや未確認の報酬があるため、配布データの切り替えを保留しています。"), kind:"deferred"};
    return publishStagedDistribution(version, clientBuildId, dictionaryCandidate);
  }));
  return result.ok ? result.value : result;
}

async function planDistributionDictionary(staging, files, baseUrl, candidate) {
  const manifest = files.get("game_assets_manifest.json");
  if (!manifest) return ok(null);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const bytes = await cacheFile(staging, manifest, baseUrl);
  const metadata = JSON.parse(rustCore().validate_game_assets_manifest(decoder.decode(bytes)));
  if (!metadata.ok) return invalidPublishedData("game_assets", manifest.path, metadata.error);
  if (await activeDictionaryMatchesManifest(metadata.value.files)) return ok(null);
  if (candidate) {
    const sourceBytes = await cacheFile(staging, files.get("game_assets_source.json"), baseUrl);
    const source = assetPolicy("sourceText", decoder.decode(sourceBytes));
    if (!source.ok) return invalidPublishedData("game_assets", "game_assets_source.json", source.error);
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
      const scene = await readVerifiedScene(staging, [...files.values()], baseUrl, "title");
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

async function publishStagedDistribution(version, clientBuildId, dictionaryCandidate) {
  if (!revisionPattern.test(version)) return fail("起動データの識別情報が不正です。");
  const baseUrl = location.href;
  const control = await caches.open("reorsg-active");
  await recoverStaticRevision(control, baseUrl);
  await requireSettledAssetOperations();
  const active = await control.match(new URL("./active", baseUrl));
  const oldName = active ? await active.text() : null;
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
  const cache = await caches.open(staticPrefix + version);
  for (const entry of next.files.values()) {
    const bytes = await cacheFile(staging, entry, baseUrl);
    await cache.put(new URL("./" + entry.path, baseUrl), new Response(bytes, {headers:{"Content-Type":entry.content_type}}));
  }
  await cache.put(new URL("./static_manifest.json", baseUrl), new Response(next.bytes, {
    headers:{"Content-Type":"application/json", "X-ReORSG-Manifest-SHA256":version},
  }));
  const operationId = await allocateLocalId("operation_id");
  const journalUrl = new URL("./static-update-journal", baseUrl);
  const journal = {operation_id:operationId, target_identity:{unit:"client", version}, base_active_revision:oldName,
    manifest_path:"static_manifest.json", manifest_sha256:version, replacement,
    ...(dictionary.value && {dictionary:dictionary.value.replacement})};
  const entries = [...replacement.created, ...replacement.replaced].map(path => next.files.get(path));
  const destinations = entries.map(entry => "./" + entry.parts.join("/"));
  if (journal.dictionary)
    destinations.push(ACTIVE_DICTIONARY_PATH, ...await dictionaryObsoletePaths(journal.dictionary, operationId, true));
  await control.put(journalUrl, Response.json({...journal, stage:"staging"}));
  let invalidTitle;
  try {
    await trackDestinationWrites(operationId, destinations, async () => {
      for (const entry of entries) {
        const saved = await storeStaticFile(entry.parts, await cacheFile(cache, entry, baseUrl), entry, "static");
        if (!saved.ok) throw new Error(saved.error);
      }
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
    await control.put(journalUrl, Response.json({...journal, stage:"verified"}));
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
  await control.put(journalUrl, Response.json({...journal, stage:"committed"}));
  return ok(null);
}

export async function requestActivation(worker, version, operationId, replacement = false) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const deadline = Date.now() + 10000;
    const timeout = setTimeout(() => { channel.port1.close(); resolve(null); }, 10000);
    channel.port1.onmessage = event => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data?.ok === true);
    };
    try {
      worker.postMessage({type:"activate", version, operationId, deadline, replacement}, [channel.port2]);
    } catch (error) {
      clearTimeout(timeout);
      channel.port1.close();
      channel.port2.close();
      reject(error);
    }
  });
}
