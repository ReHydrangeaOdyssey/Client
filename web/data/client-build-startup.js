import "../build-state.js";
import {distributionBaseUrl} from "../shared/distribution-url.js";
import {requestBuildWorker} from "./distribution-worker.js";
import {assetPolicy, fail, ok, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../shared/io.js";
import {reportError, setErrorLogClientIdentity} from "../shared/error-log.js";
import {verifyBuildDictionary} from "./client-build-dictionary-journal.js";
import {activeCacheKey, activeCacheName, revisionPattern, staticPrefix} from "./distribution-cache-names.js";
import {readActiveCacheName, staticInventory} from "./distribution-files.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";

export async function resolveStartupBuild(pageId) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined") return ok(null);
  const state = await reorsgClientBuildState();
  const trialId = new URL(location.href).searchParams.get("client_trial");
  const trial = trialId && state.pending?.id === trialId ? state.pending : null;
  if (trialId && !trial) {
    location.replace(new URL("./", distributionBaseUrl()).href);
    return fail("Clientの試行起動を終了しました。");
  }
  const expected = trial?.candidate ?? state.active;
  if (!expected) return ok(null);
  const resolved = await requestBuildWorker("client-build-status");
  if (!resolved?.ok || resolved.active?.id !== pageId ||
      resolved.active.manifestHash !== expected.manifestHash ||
      Boolean(trial) !== resolved.pending || (trial && trial.id !== resolved.trialId))
    return {...fail("起動中のページと保存済みClient Buildが一致しません。ページを再読み込みしてください。"),
      startupCode:"CLIENT_BUILD_MISMATCH"};
  return ok({...resolved, interrupted:state.interrupted});
}

export async function readActiveClientVersion(build, interrupted) {
  if (!build || !await caches.has(build.cacheName)) return null;
  const inventory = await staticInventory(await caches.open(build.cacheName), build.manifestHash, distributionBaseUrl());
  if (inventory.buildId !== build.id) throw new Error("保存済みのClient Build IDが配布目録と一致しません。");
  const {buildId, clientVersion} = inventory;
  setErrorLogClientIdentity({buildId, clientVersion});
  if (interrupted) {
    void logInterruptedBuild(interrupted).catch(exception =>
      reportError("CLIENT_BUILD_RECOVERY_LOG_FAILED", {component:"distribution", exception}));
  }
  return clientVersion;
}

export async function syncActiveBuildDictionary(build) {
  if (!build) return;
  await withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    const {active, pending, dictionaryJournal} = await reorsgClientBuildState();
    if (pending || dictionaryJournal || active?.manifestHash !== build.manifestHash ||
        active.dictionary?.generation_id !== build.dictionary?.generation_id)
      throw new Error("使用中の素材辞書が変更されました。");
    const checked = assetPolicy("dictionaryGeneration", JSON.stringify(active.dictionary ?? null));
    if (!checked.ok) throw new Error(checked.error);
    const text = JSON.stringify(checked.value);
    const path = ["assets", "dict", "active.json"];
    const saved = await readOpfsFileIfPresent(path);
    if (saved && await saved.text() === text) return;
    await writeFile(await opfsDirectory(path.slice(0, -1)), path.at(-1), text);
  });
}

async function logInterruptedBuild(interrupted) {
  const logged = reportError("CLIENT_BUILD_UPDATE_FAILED", {
    component:"distribution", operation:"rollback_interrupted_client_build",
    detail:{stage:"verify_candidate_startup", path:interrupted.path ?? "index.html",
      diagnostic:interrupted.diagnostic ?? "candidate_startup_interrupted",
      expected_build_id:interrupted.oldId, actual_build_id:interrupted.newId,
      expected_sha256:interrupted.oldHash, actual_sha256:interrupted.newHash,
      sw_state:navigator.serviceWorker.controller?.state},
  });
  if (!await logged) return;
  await reorsgClientBuildState(state => {
    const recorded = state.interrupted;
    if (recorded?.trialId === interrupted.trialId && recorded?.newHash === interrupted.newHash)
      return {...state, interrupted:null};
  });
}

export async function readSavedClientBuild(pageId) {
  const control = await caches.open(activeCacheName);
  const base = distributionBaseUrl();
  const name = await readActiveCacheName(control, new URL(activeCacheKey, base));
  if (!name?.startsWith(staticPrefix)) return null;
  const revision = name.slice(staticPrefix.length);
  if (!revisionPattern.test(revision)) return null;
  const inventory = await staticInventory(await caches.open(name), revision, base);
  const {client_build_id:id} = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(inventory.bytes));
  return id === pageId ? {id, manifestHash:revision, cacheName:name} : null;
}

export async function confirmStartupBuild(update) {
  if (!update?.pending) return ok(null);
  await verifyBuildDictionary();
  const result = await requestBuildWorker("client-build-confirm", {
    buildId:update.active.id, manifestHash:update.active.manifestHash, trialId:update.trialId,
    dictionaryGeneration:update.active.dictionary?.generation_id,
    dictionaryHash:update.active.dictionary?.manifest_sha256 ?? null,
    baseRevision:update.baseRevision,
  });
  return result?.ok ? ok(null) : {...fail("更新後の起動を確定できませんでした。"),
    startupCode:"CLIENT_BUILD_CONFIRMATION_FAILED"};
}

export async function rollbackStartupBuild(error) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined") return false;
  const trialId = new URL(location.href).searchParams.get("client_trial");
  if (!trialId) return false;
  const status = await requestBuildWorker("client-build-status");
  if (!status?.ok || !status.pending || status.trialId !== trialId) return false;
  const rolledBack = await requestBuildWorker("client-build-rollback", {
    buildId:status.active.id, trialId, diagnostic:error.diagnostic, path:error.path,
  });
  if (!rolledBack?.ok) return false;
  location.replace(new URL("./", distributionBaseUrl()).href);
  return true;
}
