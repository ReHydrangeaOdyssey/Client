import init, * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";
import {boundary, fail, ok} from "../shared/io.js";
import {readFixedClientBuild} from "./client-build/client-build-manifests.js";
import {stageClientBuild} from "./client-build/client-build-candidate.js";
import {checkDictionaryRelease, clearInitialDictionaryCache, stageDictionaryRelease} from "./dictionary/dictionary-release.js";
import {checkedDictionaryReplacement} from "./dictionary/dictionary-activation.js";
import {syncDictionaryPointer} from "./dictionary/dictionary-pointer.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./storage/offline-store.js";
import {requireSettledAssetOperations} from "./storage/asset-operation-guard.js";
import {requestBuildWorker} from "./distribution/distribution-worker.js";
import {verifyBuildDictionaryCompatibility} from "./dictionary/build-dictionary-compatibility.js";
import {applyClientBuild} from "./client-build/client-build-apply.js";
import {reportError} from "../shared/error-log.js";
import {displayInitialProgressScene} from "../scene/initial-progress-scene.js";

export async function installFirstBuild({id, hash, onProgress, progressCanvas, signal, onCommitStart, allowPartial = false}) {
  await init();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install"], async () => {
    signal?.throwIfAborted();
    const state = await reorsgClientBuildState();
    if (state.active || state.pending || state.preparing || state.dictionaryJournal)
      return fail("別の画面で配布データが変更されました。起動用データを再確認してください。");
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("初回取得の配信範囲を確認できません。");
    const published = await readFixedClientBuild({id, manifestHash:hash}, signal, scope);
    signal?.throwIfAborted();
    if (!published.ok) return published;
    const matchesStage = stage => stage?.phase === "staged" && stage.id === id && stage.manifestHash === hash;
    if (!matchesStage(state.initialStage))
      return {...fail("初回取得のBuildを確認できませんでした。起動用データを再確認してください。"),
        diagnostic:"invalid_initial_stage"};
    const release = await checkDictionaryRelease(signal, state.initialStage.dictionary, scope);
    signal?.throwIfAborted();
    if (!release.ok) return release;
    if (!published.value.generation.supported_dictionary_schema_versions.includes(release.value.manifest.dictionary_schema_version))
      return fail("このClient Buildに対応する素材辞書が公開されていません。");
    if (!state.initialStage.dictionary) {
      const dictionary = {version:release.value.manifest.dictionary_version, hash:release.value.hash};
      const saved = await reorsgClientBuildState(current => {
        if (!current.active && matchesStage(current.initialStage) && !current.initialStage.dictionary)
          return {...current, initialStage:{...current.initialStage, dictionary}};
      });
      if (saved.active || !matchesStage(saved.initialStage) || saved.initialStage.dictionary?.hash !== dictionary.hash)
        return fail("初回取得の辞書世代が変更されました。");
    }
    signal?.throwIfAborted();
    const staged = await stageDictionaryRelease(release.value, {onProgress, signal, initialScope:scope,
      initialGenerationId:state.initialStage.dictionary?.generation_id});
    if (!staged.ok) return staged;
    if (matchesStage(state.initialStage)) {
      const generationId = staged.value.generation.generationId;
      const saved = await reorsgClientBuildState(current => {
        const dictionary = current.initialStage?.dictionary;
        if (!current.active && matchesStage(current.initialStage) && dictionary?.hash === staged.value.hash)
          return {...current, initialStage:{...current.initialStage, dictionary:{...dictionary, generation_id:generationId}}};
      });
      if (saved.active || !matchesStage(saved.initialStage) ||
          saved.initialStage.dictionary?.generation_id !== generationId)
        return fail("初回取得の辞書世代が変更されました。");
    }
    signal?.throwIfAborted();
    return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      await requireSettledAssetOperations();
      signal?.throwIfAborted();
      const dictionary = staged.value;
      const {record} = await checkedDictionaryReplacement(dictionary.generation, {
        commitSha:dictionary.sourceCommit, releaseTag:null, release:dictionary,
      }, null);
      let closePreview;
      const onError = (detail, code, exception) => reportError(code ?? "INITIAL_PROGRESS_SCENE_UNAVAILABLE", {
        component:"bootstrap", operation:"display_initial_progress", exception,
        detail:{stage:"display_initial_progress", path:"./assets/scene/scene_downloading.json",
          ...(typeof detail === "object" ? detail : {})},
      });
      try {
        const built = await stageClientBuild(published.value, scope, onProgress, {
          allowUnavailableFeatures:true, initial:true, signal,
          async onInitialScene(definition) {
            if (!progressCanvas) return;
            const attempt = await boundary(() => displayInitialProgressScene(wasm, {
              ...definition, canvas:progressCanvas, version:hash, dictionary:record, onError, signal,
            }));
            signal?.throwIfAborted();
            const preview = attempt.ok ? attempt.value : attempt;
            if (preview.ok) closePreview = preview.value;
            else onError({path:preview.path ?? preview.exception?.assetPath ?? "./assets/scene/scene_downloading.json",
              diagnostic:preview.diagnostic ?? "initial_progress_scene_unavailable"}, preview.code, preview.exception);
          },
        });
        signal?.throwIfAborted();
        if (!built.ok) return built;
        const compatible = await verifyBuildDictionaryCompatibility({
          ...published.value, cacheName:built.value.cacheName,
        }, scope, record, {unavailableScenes:new Set(built.value.unavailable.keys())});
        signal?.throwIfAborted();
        if (!compatible.ok) return compatible;
        const complete = built.value.unavailable.size === 0;
        if (!complete && !allowPartial) {
          const [path, failure] = built.value.unavailable.entries().next().value;
          return ok({requiresPartialConfirmation:true, unavailableCount:built.value.unavailable.size,
            firstUnavailable:{path, kind:failure.kind}});
        }
        // Service Worker adoption and the dictionary pointer must finish together.
        onCommitStart?.();
        const candidate = {
          id, manifestHash:hash, cacheName:built.value.cacheName, dictionary:record,
          gameAssetsHash:built.value.managed.revision, active_revision:1,
        };
        const request = await requestBuildWorker("client-build-adopt-fixed", {candidate});
        if (!request?.ok) {
          const {active} = await reorsgClientBuildState();
          if (active?.id !== id || active.manifestHash !== hash || active.cacheName !== candidate.cacheName ||
              active.gameAssetsHash !== candidate.gameAssetsHash || active.active_revision !== candidate.active_revision ||
              active.dictionary?.generation_id !== record.generation_id ||
              active.dictionary?.manifest_sha256 !== record.manifest_sha256)
            return {...fail("初回取得した配布データを確定できませんでした。"),
              path:request?.path, logContext:request?.logContext,
              diagnostic:request?.logContext?.diagnostic ?? request?.reason ?? "worker_no_response"};
        }
        await syncDictionaryPointer(record);
        const cleared = await boundary(() => clearInitialDictionaryCache(dictionary.hash));
        if (!cleared.ok) reportError("INITIAL_DICTIONARY_CACHE_CLEANUP_FAILED", {
          component:"bootstrap", operation:"clear_initial_dictionary_cache", exception:cleared.exception,
        });
        return ok({complete});
      } finally {
        const closed = await boundary(() => closePreview?.());
        if (!closed.ok) onError(null, "INITIAL_PROGRESS_SCENE_CLOSE_FAILED", closed.exception);
      }
    });
  });
}

export async function repairInstalledBuild({id, hash, onProgress}) {
  await init();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install", "reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (active?.id !== id || active.manifestHash !== hash || pending || preparing || dictionaryJournal)
      return fail("修復対象のBuildが変更されたか、ほかの更新処理が実行中です。");
    await requireSettledAssetOperations();
    const fixed = await readFixedClientBuild({id, manifestHash:hash});
    if (!fixed.ok) return fixed;
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("修復するBuildの配信範囲を確認できません。");
    return stageClientBuild(fixed.value, scope, onProgress, {repairActive:true});
  });
}

export async function prepareReplacementBuild({id, hash, previousId, previousHash, onProgress}) {
  await init();
  setRustCore(wasm);
  const expected = active => active?.id === previousId && active.manifestHash === previousHash;
  const checked = await withLocks(
    ["reorsg-bootstrap-install", "reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
      const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
      if (!expected(active) || active.id === id || pending || preparing || dictionaryJournal)
        return fail("使用中のBuildが変更されたか、ほかの更新処理が実行中です。");
      await requireSettledAssetOperations();
      const published = await readFixedClientBuild({id, manifestHash:hash});
      if (!published.ok) return published;
      const scope = (await navigator.serviceWorker.getRegistration())?.scope;
      if (!scope) return fail("更新候補の配信範囲を確認できません。");
      const staged = await stageClientBuild(published.value, scope, onProgress);
      return staged.ok ? ok({candidate:published.value, staged:staged.value, active, scope}) : staged;
    },
  );
  if (!checked.ok) return checked;
  return ok({
    id, hash, previousId, previousHash,
    async apply() {
      const state = await reorsgClientBuildState();
      if (!expected(state.active) || state.active.active_revision !== checked.value.active.active_revision ||
          state.pending || state.preparing || state.dictionaryJournal)
        return fail("使用中の配布データが変更されました。候補Buildを再確認してください。");
      return applyClientBuild({...checked.value, canApply:() => true});
    },
  });
}
