import {boundary, fail, ok} from "../shared/io.js";
import {confirmCriticalSceneFiles} from "../scene/scene-resources.js";
import {decodeScene} from "../scene/scene-schema.js";
import {CHARACTER_FALLBACK} from "./asset-source.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";

export function checkOnlineFormationEntry(name, session) {
  if (name === "edit_arena_formation" || name === "edit_guild_formation") {
    if (!session?.connected) return {...fail("この編成を開くにはログインが必要です。"),
      code:"ONLINE_FORMATION_LOGIN_REQUIRED"};
    if (navigator.onLine === false) return {...fail("この編成を開くにはサーバーに接続できる状態が必要です。"),
      code:"ONLINE_FORMATION_CONNECTION_REQUIRED"};
  }
  return ok(null);
}

export async function checkGameplayEntry(name, sceneAssets, gameAssets, session, signal) {
  signal?.throwIfAborted();
  if (name === "title") return ok(null);
  const online = checkOnlineFormationEntry(name, session);
  if (!online.ok) return online;
  if (!navigator.locks)
    return {...fail("このブラウザーでは素材データの排他確認を利用できません。"), code:"STORAGE_LOCK_UNAVAILABLE"};
  const checked = await boundary(() => navigator.locks.request("asset-storage-io", {mode:"shared", ifAvailable:true}, async lock => {
    signal?.throwIfAborted();
    if (!lock) return {...fail("素材データを更新しています。"), code:"STORAGE_BUSY"};
    await requireSettledAssetOperations();
    signal?.throwIfAborted();
    const dictionaries = await boundary(() => sceneAssets.prepareDictionaries());
    signal?.throwIfAborted();
    if (!dictionaries.ok)
      return {...dictionaries, path:dictionaries.exception?.assetPath,
        code:dictionaries.code ?? "ASSET_DICTIONARY_UNAVAILABLE", dictionaryRepair:true};
    const empty = [...sceneAssets.dictionaries].find(([, dictionary]) => dictionary.paths.size === 0);
    if (empty || !sceneAssets.dictionaries.size)
      return {...fail("利用できる素材辞書の項目がありません。"),
        code:"ASSET_DICTIONARY_UNAVAILABLE", dictionaryRepair:true,
        path:empty && `./assets/dict/${empty[0]}/assets_dict.json`, diagnostic:"empty_asset_dictionary"};
    const fallback = await gameAssets.readCharacterFallbackImage({signal});
    if (!fallback.ok) return {...fallback, code:"CHARACTER_FALLBACK_LOAD_FAILED"};
    fallback.value.close();
    signal?.throwIfAborted();
    return ok(null);
  }));
  return checked.ok ? checked.value : Object.assign(checked, {
    code:checked.code ?? "SCENE_ENTRY_STORAGE_FAILED",
    diagnostic:checked.reason ?? "gameplay_storage_check_failed",
  });
}

export async function prepareStartupGameData({
  gameAssets, files, readScene, wasm, recoveryAssets, hasSource, networkOnly,
  pendingDeletion, firstConnection, signal, startupDownloadCancel, onProgress,
  onVerifiedInitial, onFallbackFailure,
}) {
  let initiallyPrepared = null;
  if (!pendingDeletion) {
    const attempt = await boundary(() => gameAssets.prepareCharacterFallback(
      files.find(entry => entry.path === CHARACTER_FALLBACK.slice(2)),
      {redownload: networkOnly, signal, onInitial() { startupDownloadCancel.hidden = false; }},
    ));
    const fallback = attempt.ok ? attempt.value : attempt;
    signal.throwIfAborted();
    if (!fallback.ok) {
      if (firstConnection || networkOnly) return {...fallback,
        startupCode:"CHARACTER_FALLBACK_LOAD_FAILED",
        startupMessage:"キャラクター表示に必要な代替画像を読み込めませんでした。"};
      onFallbackFailure?.(fallback);
    }
    const firstGameData = hasSource &&
      (networkOnly || !startupDownloadCancel.hidden || await gameAssets.needsInitialGameData());
    if (firstGameData) startupDownloadCancel.hidden = false;
    initiallyPrepared = firstGameData
      ? await gameAssets.prepare({redownload:networkOnly, signal, onProgress})
      : null;
    signal.throwIfAborted();
    startupDownloadCancel.hidden = true;
    const publication = initiallyPrepared?.publication;
    if (firstConnection) {
      if (initiallyPrepared?.ok === false) return {...initiallyPrepared, setup:true};
      if (publication && publication.stored !== publication.total) return {ok:false, setup:true, publication};
    }
    if (initiallyPrepared?.ok && fallback.ok && (!publication || publication.stored === publication.total))
      await onVerifiedInitial?.();
    const checked = await checkSavedTitle(readScene, wasm, recoveryAssets, signal);
    if (!checked.ok) {
      const initialTitlePending = initiallyPrepared?.ok !== false &&
        (!publication || publication.stored === publication.total);
      return {...checked, setup:firstConnection, initialTitlePending, publication};
    }
  }
  return ok(initiallyPrepared);
}

export async function checkSavedTitle(readScene, wasm, assets, signal) {
  signal?.throwIfAborted();
  const title = await readScene("title", signal);
  signal?.throwIfAborted();
  if (!title.ok) {
    const startupCode = title.kind === "invalid_published_data" ? "PUBLISHED_SCENE_INVALID"
      : title.kind === "missing" ? "SCENE_DATA_MISSING" : "SCENE_DATA_READ_FAILED";
    return {...title, startupCode, startupMessage:"タイトルの画面データを確認できませんでした。"};
  }
  const schema = decodeScene(wasm, title.value, "title");
  if (!schema.ok) return {...schema, startupCode:"SCENE_DATA_INVALID", path:"./assets/scene/title.json",
    startupMessage:"タイトルの画面データに問題があります。"};
  const checked = await confirmCriticalSceneFiles(schema.value, assets, signal);
  return checked.ok ? checked : {...checked, startupCode:checked.code,
    startupMessage:"タイトルに必要な素材を確認できませんでした。起動エラーの詳細を確認してください。"};
}
