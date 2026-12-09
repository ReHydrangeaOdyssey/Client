import {boundary, fail, ok, opfsDirectory, readDirectoryFile} from "../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";
import {readActiveRecord} from "./dictionary-generation.js";
import {managedAssetInventory, managedAssetMarker} from "./managed-asset-paths.js";
import {verifyCachedStaticFile, staticInventory} from "./distribution-files.js";
import {staticPrefix} from "./distribution-cache-names.js";
import {stageClientBuild} from "./client-build-candidate.js";
import {requestBuildWorker} from "./distribution-worker.js";

export async function recordInitialClientBuild(id, version, onProgress) {
  const result = await boundary(() => withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    const controller = await requestBuildWorker("distribution-build");
    if (!registration || controller?.clientBuildId !== id || controller?.protocol !== 1)
      return fail("初回取得したBuildをService Workerで確認できません。");
    const {scope} = registration;
    const original = await caches.open(staticPrefix + version);
    const inventory = await staticInventory(original, version, scope);
    const {files} = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(inventory.bytes));
    const dictionary = await readActiveRecord(await opfsDirectory(["assets", "dict"]));
    const control = await opfsDirectory(["cache", "game_assets"]);
    const marker = await managedAssetMarker(control, "candidate.json");
    if (!dictionary || !marker || marker.build !== version || marker.unavailable?.length || !marker.materialized)
      return fail("初回取得したゲームデータの一部をまだ確認できません。");
    const managed = await managedAssetInventory(marker);
    const staged = await stageClientBuild({id, manifestHash:version, bytes:inventory.bytes, files}, scope, onProgress, {
      async readSource(entry) {
        if (inventory.files.has(entry.path))
          return verifyCachedStaticFile(original, new URL(entry.path, scope), entry, "static");
        const file = await readDirectoryFile(managed.directory, entry.sha256);
        return ok(await file.arrayBuffer());
      },
    });
    if (!staged.ok) return staged;
    const registered = await requestBuildWorker("client-build-adopt-initial", {candidate:{
      id, manifestHash:version, cacheName:staged.value.cacheName, dictionary,
      gameAssetsHash:staged.value.managed.revision,
    }});
    return registered?.ok ? ok(null) : fail("初回取得したBuild世代の確定に失敗しました。");
  }));
  return result.ok ? result.value : result;
}
