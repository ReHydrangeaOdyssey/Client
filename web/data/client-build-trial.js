import {setRustCore} from "../shared/rust-core.js";
import {confirmStartupBuild, rollbackStartupBuild} from "./client-build-startup.js";
import {requestBuildWorker} from "./distribution-worker.js";
import {cacheFile, readVerifiedScene, staticInventory, verifiedBytes} from "./distribution-files.js";
import {offlineTransaction} from "./offline-store.js";
import {openBuildFile} from "./client-build-storage.js";
import {CHARACTER_FALLBACK, GAME_ASSETS_MANIFEST_PATH} from "./asset-source.js";
import {decodeFile, parseGameAssetsManifest} from "./game-assets-files.js";
import {openTrialAssets} from "./trial-asset-channel.js";
import {renderTrialTitle} from "../scene/trial-scene-renderer.js";

function requireSuccess(result) {
  if (!result.ok) throw Object.assign(new Error(result.error), {diagnostic:result.diagnostic, path:result.path});
  return result.value;
}

async function verifyFallback(wasm, trial, files, cache, scope) {
  const path = CHARACTER_FALLBACK.slice(2);
  let entry = files.get(path);
  if (!entry) {
    const bytes = await cacheFile(cache, files.get(GAME_ASSETS_MANIFEST_PATH), scope);
    const inventory = requireSuccess(parseGameAssetsManifest(wasm, bytes));
    entry = inventory.files.find(file => file.path === CHARACTER_FALLBACK && file.kind === "fallback_asset");
  }
  if (!entry) throw new Error("試験起動に必要な代替画像が配布目録にありません。");
  const file = await openBuildFile(trial.active.id, path);
  const bytes = requireSuccess(await verifiedBytes(file, entry, "game_assets"));
  requireSuccess(await decodeFile(wasm, {...entry, path:CHARACTER_FALLBACK, kind:"fallback_asset"}, bytes, {}));
}

async function inspectTrial(trial) {
  const wasm = await import("../pkg/reorsg_client.js");
  await wasm.default();
  setRustCore(wasm);
  const deletion = await offlineTransaction((_state, control) => ({answer:control}), false, {existingOnly:true});
  if (deletion.pending) throw new Error("保存データの削除を完了してから更新してください。");

  const {cacheName, manifestHash} = trial.active;
  if (!await caches.has(cacheName)) throw new Error("試験起動用の配布データがありません。");
  const cache = await caches.open(cacheName);
  const scope = (await navigator.serviceWorker.getRegistration())?.scope;
  if (!scope) throw new Error("試験起動の配信範囲を確認できません。");
  const {files} = await staticInventory(cache, manifestHash, scope);
  await verifyFallback(wasm, trial, files, cache, scope);
  const indexPath = "assets/scene/scene_index.json";
  const index = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(await cacheFile(cache, files.get(indexPath), scope)));
  const title = requireSuccess(await readVerifiedScene(cache, files, scope, "title"));
  const channel = await openTrialAssets(trial.active.dictionary);
  try {
    await renderTrialTitle(wasm, {manifestHash, generation:trial.active.dictionary.generation_id, index, title}, channel.port);
  } finally {
    channel.close();
  }
}

export async function runClientBuildTrial(trialId) {
  const pageId = Number(document.querySelector('meta[name="client-build-id"]')?.content);
  try {
    const trial = await requestBuildWorker("client-build-status");
    if (!trial?.ok || !trial.pending || trial.trialId !== trialId || trial.active?.id !== pageId)
      throw new Error("試験起動の対象を確認できません。");
    await inspectTrial(trial);
    requireSuccess(await confirmStartupBuild(trial));
    location.replace(new URL("./", location.href).href);
  } catch (exception) {
    if (!await rollbackStartupBuild({exception, diagnostic:exception.diagnostic, path:exception.path}).catch(() => false))
      location.replace(new URL("./", location.href).href);
  }
}
