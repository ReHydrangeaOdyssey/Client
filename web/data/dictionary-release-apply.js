import {assetPolicy, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {questBlocksDataSwitch} from "../quest/quest-storage.js";
import {assetPreferences} from "./asset-preferences.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {verifyBuildDictionaryCompatibility} from "./build-dictionary-compatibility.js";
import {archiveBuildDictionary, recoverBuildDictionary, verifyBuildDictionary} from "./client-build-dictionary-journal.js";
import {selectedClientBuild} from "./client-build-storage.js";
import {staticInventory} from "./distribution-files.js";
import {requestBuildWorker} from "./distribution-worker.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";
import {planStaticDictionaryReplacement} from "./dictionary-staging.js";
import {fetchDictionaryPolicy, readDictionaryUpdatePreference, saveOperatorPolicy} from "./dictionary-update-policy.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";

function deferred(error, diagnostic) {
  return {...fail(error), kind:"deferred", diagnostic};
}

async function currentPolicy(locked) {
  const operator = await fetchDictionaryPolicy();
  if (!operator.ok) return deferred("運営の更新設定を確認できません。", "operator_policy_unavailable");
  await saveOperatorPolicy(operator.value.text, {locked});
  return operator.value.enabled ? ok(null)
    : deferred("運営が辞書の更新を停止しています。", "operator_dictionary_update_disabled");
}

export async function applyPublishedDictionary({
  canApply, stopRuntime, onProgress, chooseRelocationGroup, manual = false, release,
}) {
  const build = selectedClientBuild();
  if (!build?.dictionary?.dictionary_version)
    return deferred("使用中の辞書の配布世代を確認できません。", "active_dictionary_missing");
  if (!manual && !await readDictionaryUpdatePreference()) return ok({changed:false});
  const policy = await currentPolicy(false);
  if (!policy.ok) return policy;
  const published = release ? ok(release) : await checkDictionaryRelease();
  if (!published.ok) return published;
  const next = published.value.manifest.dictionary_version;
  const current = build.dictionary.dictionary_version;
  if (next < current || (next === current && published.value.hash === build.dictionary.manifest_sha256))
    return ok({changed:false});
  if (next === current)
    return {...fail("同じ辞書世代に異なる配布目録が公開されています。"), diagnostic:"dictionary_manifest_conflict"};
  const acquired = await stageDictionaryRelease(published.value, {onProgress, expectedActive:build});
  if (!acquired.ok) return acquired;
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) return deferred("配布範囲を確認できません。", "worker_control_unavailable");

  return withLocks(["reorsg-client-build-check", "reorsg-quest-run", "offline-economy-write",
    "reorsg-quest-party", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    if (!canApply() || selectedClientBuild() !== build || await questBlocksDataSwitch())
      return deferred("進行中の操作が終わってから更新してください。", "game_operation_active");
    await requireSettledAssetOperations();
    if (!manual && !await readDictionaryUpdatePreference()) return ok({changed:false});
    const ownership = await requestBuildWorker("dictionary-update-owner");
    if (!ownership?.ok)
      return deferred("ほかのClientを閉じてから素材辞書を更新してください。", ownership?.reason);
    try {
      const {active} = await reorsgClientBuildState();
      if (active?.manifestHash !== build.manifestHash || active.dictionary?.generation_id !== build.dictionary.generation_id ||
          active.active_revision !== build.active_revision)
        return deferred("使用中の配布世代が変更されました。", "dictionary_generation_changed");
      const staged = acquired.value;
      const plan = await planStaticDictionaryReplacement(staged.generation, {
        commit_sha:staged.sourceCommit, release_tag:null,
      }, [], {
        release:staged, activeDictionary:active.dictionary,
        chooseRelocationGroup:manual ? chooseRelocationGroup : undefined,
        allowOverwrite:manual && (await assetPreferences()).allow_user_asset_override === true,
        confirmRelocation({sources, targets, overwrites, evidence}) {
          if (!manual) return false;
          return window.confirm([`「${evidence.original_filename}」の保存先を変更しますか？`,
            "現在の保存先", ...sources, "変更後の保存先",
            ...targets.map(path => overwrites.includes(path) ? `${path}（上書き）` : path)].join("\n"));
        },
      });
      if (!plan || plan.confirmation)
        return deferred("利用者素材の再照合が必要なため、辞書の更新を保留しました。", "dictionary_relocation_required");
      const cache = await caches.open(build.cacheName);
      const saved = await staticInventory(cache, build.manifestHash, scope);
      const identity = assetPolicy("staticManifestV3", new TextDecoder("utf-8", {fatal:true}).decode(saved.bytes));
      if (!identity.ok) return identity;
      const target = {...build, generation:identity.value};
      const preserve = new Set();
      const compatible = await verifyBuildDictionaryCompatibility(target, scope, plan.next, {
        previous:plan.previous, preserve, checkCritical:plan.obsolete.length === 0, fetchMissingOptionalScenes:true,
      });
      if (!compatible.ok) return compatible;
      if (plan.obsolete.length && (!manual || !window.confirm(`辞書更新に伴い素材 ${plan.obsolete.length} 件を退避しますか？`)))
        return deferred("素材の退避が確認されていません。", "dictionary_relocation_deferred");
      if (!canApply()) return deferred("画面の状態が変わりました。", "game_operation_active");
      stopRuntime();
      const operation = await archiveBuildDictionary(plan, build.manifestHash, ownership.clientId);
      await verifyBuildDictionary();
      if (operation !== null) {
        const available = await verifyBuildDictionaryCompatibility(target, scope, plan.next, {
          preserve, fetchMissingOptionalScenes:true,
        });
        if (!available.ok) return available;
      }
      const allowed = await currentPolicy(true);
      if (!allowed.ok) return allowed;
      const committed = await requestBuildWorker("dictionary-update-commit", {
        expectedRevision:build.manifestHash, baseRevision:build.active_revision ?? build.dictionary.active_revision,
        baseDictionary:build.dictionary.generation_id, dictionary:plan.next, operation,
      });
      if (!committed?.ok) {
        const {active} = await reorsgClientBuildState();
        if (active?.manifestHash !== build.manifestHash || active.dictionary?.generation_id !== plan.next.generation_id)
          return deferred("素材辞書の切り替えを確認できませんでした。", "dictionary_commit_failed");
      }
      await writeFile(await opfsDirectory(["assets", "dict"]), "active.json", JSON.stringify(plan.next));
      return ok({changed:true});
    } finally {
      try { await recoverBuildDictionary({locked:true}); }
      finally { await requestBuildWorker("client-build-release"); }
    }
  });
}
