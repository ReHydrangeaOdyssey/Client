import {boundary, fail, ok} from "../shared/io.js";
import {requireSettledAssetOperations} from "../data/storage/asset-operation-guard.js";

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
