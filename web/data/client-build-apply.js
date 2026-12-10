import {assetPolicy, boundary, fail, ok, opfsDirectory, readOpfsFileIfPresent} from "../shared/io.js";
import {questBlocksDataSwitch} from "../quest/quest-storage.js";
import {ASSET_STORAGE_WRITE_LOCKS, offlineTransaction, withLocks} from "./offline-store.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {prepareVersionedDictionary, readActiveRecord} from "./dictionary-generation.js";
import {planStaticDictionaryReplacement} from "./dictionary-staging.js";
import {managedAssetPathKeys} from "./managed-asset-paths.js";
import {openBuildFile} from "./client-build-storage.js";
import {DICTIONARY_DIGESTS_PATH, GAME_ASSETS_SOURCE_PATH} from "./asset-source.js";
import {archiveBuildDictionary, recoverBuildDictionary} from "./client-build-dictionary-journal.js";
import {assetPreferences} from "./asset-preferences.js";
import {fetchDictionaryPolicy, readDictionaryPolicy, saveOperatorPolicy} from "./dictionary-update-policy.js";
import {controlCandidateBuild, requestBuildWorker} from "./distribution-worker.js";
import {checkPublishedClientBuild} from "./distribution-metadata.js";
import {cacheFile, staticInventory} from "./distribution-files.js";
import {staticPrefix} from "./distribution-cache-names.js";
import {verifyBuildDictionaryCompatibility} from "./build-dictionary-compatibility.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";
import {runIsolatedSaveProbe} from "./isolated-save-probe.js";

function defer(message, diagnostic) {
  return {...fail(message), kind:"deferred", diagnostic};
}

async function probeSaveReader(scope, active, candidate, staged) {
  const cacheName = active.cacheName ?? staticPrefix + active.manifestHash;
  if (!await caches.has(cacheName))
    return defer("使用中のBuildの検証済み復旧データがなく、保存データの互換性を確認できません。", "save_compatibility_unverified");
  const cache = await caches.open(cacheName);
  const previous = await staticInventory(cache, active.manifestHash, scope);
  const stagedCache = await caches.open(staged.cacheName);
  const inventory = await staticInventory(stagedCache, candidate.manifestHash, scope);
  const storage = "data/offline-store.js";
  const currentStore = await cacheFile(cache, previous.files.get(storage), scope);
  const candidateStore = await cacheFile(stagedCache, inventory.files.get(storage), scope);
  const decoder = new TextDecoder("utf-8", {fatal:true});
  const existing = decoder.decode(currentStore);
  const declared = /^const OFFLINE_DATABASE_VERSION = ([1-9][0-9]*);\r?$/m;
  const currentVersion = declared.exec(existing)?.[1] ?? /indexedDB\.open\("reorsg-offline",([1-9][0-9]*)\)/.exec(existing)?.[1];
  if (!currentVersion || declared.exec(decoder.decode(candidateStore))?.[1] !== currentVersion)
    return defer("候補Buildで既存の保存データを安全に読み込めることを確認できませんでした。", "save_compatibility_unverified");
  const saved = await offlineTransaction((state, control) => ({answer:{state, control}}), false, {existingOnly:true});
  const names = {
    party:"quest_party.json",
    characterDisplay:"character_display_selections.json",
    enemyDisplay:"enemy_display_selections.json",
  };
  await Promise.all(Object.entries(names).map(async ([key, filename]) => {
    const file = await readOpfsFileIfPresent(["settings", filename]);
    saved[key] = file ? await file.text() : null;
  }));
  const wasm = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client_bg.wasm"), scope);
  const moduleBytes = await cacheFile(stagedCache, inventory.files.get("pkg/reorsg_client.js"), scope);
  const runner = await cacheFile(cache, previous.files.get("data/client-build-save-probe.js"), scope);
  const url = new URL(`__build_probe/${candidate.manifestHash}/frame.html`, scope).href;
  const result = await runIsolatedSaveProbe(url, {
    runner:decoder.decode(runner), moduleBytes, wasm, saved, manifest:staged.managed.manifest, files:staged.managed.files,
  });
  return result?.ok ? ok(null)
    : defer("候補Buildで既存の保存データを安全に読み込めることを確認できませんでした。", "save_compatibility_unverified");
}

async function resolveDictionary(candidate, staged, scope, active) {
  const {entries} = staged.managed;
  if (candidate.generation) {
    const checked = assetPolicy("dictionaryGeneration", JSON.stringify(active.dictionary ?? null));
    if (!checked.ok) return defer("使用中の素材辞書を確認できません。", "active_dictionary_missing");
    return resolveFixedDictionary({...candidate, cacheName:staged.cacheName}, scope, checked.value, entries);
  }
  const current = await readActiveRecord(await opfsDirectory(["assets", "dict"]));
  if (!current) return defer("使用中の素材辞書を確認できません。", "active_dictionary_missing");
  if (assetPolicy("dictionaryMatchesManifest", current, entries).value) return ok({record:current, plan:null});
  const source = assetPolicy("sourceText", await (await openBuildFile(candidate.id, GAME_ASSETS_SOURCE_PATH)).text());
  if (!source.ok) return source;
  const operator = await fetchDictionaryPolicy();
  if (!operator.ok) return defer("運営の辞書更新設定を確認できないため、更新を保留します。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked:true});
  if (!operator.value.enabled)
    return defer("運営が素材辞書の更新を停止しています。", "operator_dictionary_update_disabled");
  if (!(await readDictionaryPolicy()).automatic &&
      !window.confirm("候補Buildには更新された素材辞書が含まれています。辞書も更新しますか？"))
    return defer("素材辞書の更新を確認するまで、Clientの更新を保留します。", "dictionary_update_deferred");
  const digestListText = await (await openBuildFile(candidate.id, DICTIONARY_DIGESTS_PATH)).text();
  const dictionary = await prepareVersionedDictionary({
    validationLevel:"digest_verified", digestListText,
    async readSource(path, limit) {
      const file = await openBuildFile(candidate.id, path);
      if (file.size > limit) throw new Error("Dictionary exceeds the permitted size");
      return file.arrayBuffer();
    },
  });
  return planDictionary(dictionary, source.value, entries);
}

async function resolveFixedDictionary(candidate, scope, current, entries) {
  const compatible = await verifyBuildDictionaryCompatibility(candidate, scope, current);
  if (compatible.ok) return ok({record:current, plan:null});
  if (compatible.kind !== "deferred") return compatible;
  const operator = await fetchDictionaryPolicy();
  if (!operator.ok) return defer("運営の辞書更新設定を確認できません。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked:true});
  if (!operator.value.enabled) return defer("運営が素材辞書の更新を停止しています。", "operator_dictionary_update_disabled");
  if (!window.confirm("更新するBuildには別の素材辞書が必要です。Buildと辞書を一緒に更新しますか？"))
    return defer("素材辞書の同時更新を確認するまで、Clientの更新を保留します。", "dictionary_update_deferred");
  const published = await checkDictionaryRelease();
  if (!published.ok) return published;
  const incoming = published.value.manifest;
  if (incoming.dictionary_version <= (current.dictionary_version ?? 0) ||
      !candidate.generation.supported_dictionary_schema_versions.includes(incoming.dictionary_schema_version))
    return defer("更新するBuildに対応する新しい辞書が見つかりません。", "compatible_dictionary_release_unavailable");
  const staged = await stageDictionaryRelease(published.value, {locked:true});
  if (!staged.ok) return staged;
  const release = staged.value;
  const replacement = await planDictionary(release.generation, {
    commit_sha:release.sourceCommit, release_tag:null,
  }, entries, release, current);
  if (!replacement.ok) return replacement;
  const preserve = new Set();
  const {plan, record} = replacement.value;
  const verified = await verifyBuildDictionaryCompatibility(candidate, scope, record, {
    previous:current, preserve, checkCritical:plan.obsolete.length === 0,
  });
  return verified.ok ? ok({...replacement.value, preserve}) : verified;
}

async function planDictionary(dictionary, source, entries, release, activeDictionary) {
  const plan = await planStaticDictionaryReplacement(dictionary, source, entries, {
    release, activeDictionary,
    allowOverwrite:(await assetPreferences()).allow_user_asset_override === true,
    async chooseRelocationGroup(name, groups) {
      const choices = Object.entries(groups);
      const display = choices.map(([, paths], index) => `${index + 1}. ${paths.join("、")}`).join("\n");
      const choice = window.prompt(`「${name}」の再配置先の番号を選んでください。\n${display}`);
      return /^[1-9][0-9]*$/.test(choice ?? "") ? choices[Number(choice) - 1]?.[0] : null;
    },
    confirmRelocation({sources, targets, overwrites, evidence}) {
      return window.confirm([
        `「${evidence.original_filename}」を候補Buildの辞書に合わせて再配置しますか？`,
        "現在の保存先", ...sources, "変更後の保存先",
        ...targets.map(path => overwrites.includes(path) ? `${path}（上書き）` : path),
      ].join("\n"));
    },
  });
  if (!plan || plan.confirmation)
    return defer("保存済み素材の再照合が必要です。素材を保持し、Clientの更新を保留しました。", "dictionary_relocation_required");
  if (plan.obsolete.length && !window.confirm(`旧辞書の素材 ${plan.obsolete.length} 件を退避して更新しますか？`))
    return defer("素材の退避を確認するまで、Clientの更新を保留します。", "dictionary_relocation_deferred");
  return ok({record:plan.next, plan});
}

async function validateManagedDestinations(entries) {
  const known = await managedAssetPathKeys();
  for (const entry of entries) {
    const path = entry.path.slice("./assets/".length);
    const key = assetPolicy("assetPathKey", path);
    if (!key.ok || known.has(key.value)) continue;
    if (await readOpfsFileIfPresent(["assets", ...path.split("/")]))
      return {...defer("取り込み済み素材と候補Buildの保存先が重なっています。", "managed_asset_destination_conflict"),
        path:entry.path};
  }
  return ok(null);
}

export async function applyClientBuild({candidate, staged, active, scope, canApply}) {
  const names = ["reorsg-client-build-check", "reorsg-quest-run",
    "offline-economy-write", "reorsg-quest-party", ...ASSET_STORAGE_WRITE_LOCKS];
  const applied = await boundary(() => withLocks(names, async () => {
    if (!canApply() || await questBlocksDataSwitch())
      return defer("進行中のゲームや保存処理を終えてから、更新を適用してください。", "game_operation_active");
    await requireSettledAssetOperations();
    const current = candidate.generation ? (await reorsgClientBuildState()).active : active;
    if (!current || current.id !== active.id || current.manifestHash !== active.manifestHash ||
        (active.active_revision !== undefined && current.active_revision !== active.active_revision))
      return defer("使用中の配布世代が変わりました。候補Buildを再確認してください。", "active_build_changed");
    const compatible = await probeSaveReader(scope, active, candidate, staged);
    if (!compatible.ok) return compatible;
    const safe = await validateManagedDestinations(staged.managed.entries);
    if (!safe.ok) return safe;
    const dictionary = await resolveDictionary(candidate, staged, scope, current);
    if (!dictionary.ok) return dictionary;
    const latest = await checkPublishedClientBuild(candidate);
    if (!latest.ok) return latest;
    if (latest.value.changed) return defer("公開Buildが変わりました。もう一度更新を確認してください。", "published_build_changed");
    if (!await controlCandidateBuild(candidate.id))
      return defer("候補のService Workerをまだ使用できません。しばらく待って再試行してください。", "worker_control_unavailable");
    if (!canApply())
      return defer("現在の画面から更新を適用できません。", "game_operation_active");
    if (dictionary.value.plan) {
      const policy = await fetchDictionaryPolicy();
      if (!policy.ok || !policy.value.enabled)
        return defer("運営の辞書更新許可を再確認できないため、更新を保留します。", "operator_policy_unavailable");
      await saveOperatorPolicy(policy.value.text, {locked:true});
    }
    const ownership = await requestBuildWorker("client-build-owner");
    if (ownership?.reason === "other_client_open")
      return defer("ほかのClientのタブやPWAウィンドウを閉じてから、更新を適用してください。", "other_client_open");
    if (!ownership?.ok) return fail("更新を実行するウィンドウを確認できませんでした。");
    try {
      if (candidate.generation) {
        const latestActive = (await reorsgClientBuildState()).active;
        if (latestActive?.manifestHash !== current.manifestHash ||
            latestActive?.active_revision !== current.active_revision)
          return defer("使用中の配布世代が変わりました。候補Buildを再確認してください。", "active_build_changed");
      }
      const dictionaryOperation = await archiveBuildDictionary(dictionary.value.plan, candidate.manifestHash, ownership.clientId);
      if (dictionaryOperation !== null && candidate.generation) {
        const repeated = await verifyBuildDictionaryCompatibility({...candidate, cacheName:staged.cacheName}, scope,
          dictionary.value.record, {preserve:dictionary.value.preserve});
        if (!repeated.ok) return repeated;
        const permission = await fetchDictionaryPolicy();
        if (!permission.ok || !permission.value.enabled)
          return defer("運営の辞書更新許可を再確認できないため、更新を保留します。", "operator_policy_unavailable");
      }
      if (!canApply())
        return defer("現在の画面から更新を適用できません。", "game_operation_active");
      const result = await requestBuildWorker("client-build-begin", {
        candidate:{id:candidate.id, manifestHash:candidate.manifestHash, cacheName:staged.cacheName,
          gameAssetsHash:staged.managed.revision, dictionary:dictionary.value.record},
        expectedRevision:active.manifestHash, expectedBuildId:active.id, dictionaryOperation,
        expectedActiveRevision:current.active_revision,
      });
      if (result?.ok && result.trialId) return ok(result.trialId);
      const {pending} = await reorsgClientBuildState();
      if (pending?.owner === ownership.clientId && pending.candidate?.id === candidate.id)
        return ok(pending.id);
      return {...fail("Clientの更新を確定できませんでした。"), diagnostic:result?.reason ?? "worker_no_response"};
    } finally {
      try { await recoverBuildDictionary({locked:true}); }
      finally { await requestBuildWorker("client-build-release"); }
    }
  }));
  return applied.ok ? applied.value : applied;
}
