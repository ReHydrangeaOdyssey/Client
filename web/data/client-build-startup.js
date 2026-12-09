import "../build-state.js";
import {requestBuildWorker} from "./distribution-worker.js";
import {fail, ok} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {verifyBuildDictionary} from "./client-build-dictionary-journal.js";
import {activeCacheKey, activeCacheName, revisionPattern, staticPrefix} from "./distribution-cache-names.js";
import {readActiveCacheName, staticInventory} from "./distribution-files.js";

export async function resolveStartupBuild(pageId) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined") return ok(null);
  const state = await reorsgClientBuildState();
  if (state.interrupted) {
    void logInterruptedBuild(state.interrupted).catch(exception =>
      reportError("CLIENT_BUILD_RECOVERY_LOG_FAILED", {component:"distribution", exception}));
  }
  const trialId = new URL(location.href).searchParams.get("client_trial");
  const trial = trialId && state.pending?.id === trialId ? state.pending : null;
  if (trialId && !trial) {
    location.replace(new URL("./", location.href).href);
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
  return ok(resolved);
}

async function logInterruptedBuild(interrupted) {
  const logged = reportError("CLIENT_BUILD_UPDATE_FAILED", {
    component:"distribution", operation:"rollback_interrupted_client_build",
    detail:{stage:"verify_candidate_startup", path:"index.html",
      diagnostic:interrupted.diagnostic ?? "candidate_startup_interrupted",
      expected_build_id:interrupted.oldId, actual_build_id:interrupted.newId,
      expected_sha256:interrupted.oldHash, actual_sha256:interrupted.newHash,
      sw_state:navigator.serviceWorker.controller?.state},
  });
  if (logged) await logged;
  await reorsgClientBuildState(state => {
    if (state.interrupted?.newHash === interrupted.newHash) return {...state, interrupted:null};
  });
}

export async function readSavedClientBuild(pageId) {
  const control = await caches.open(activeCacheName);
  const name = await readActiveCacheName(control, new URL(activeCacheKey, location.href));
  if (!name?.startsWith(staticPrefix)) return null;
  const revision = name.slice(staticPrefix.length);
  if (!revisionPattern.test(revision)) return null;
  const inventory = await staticInventory(await caches.open(name), revision, location.href);
  const {client_build_id:id} = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(inventory.bytes));
  return id === pageId ? {id, manifestHash:revision, cacheName:name} : null;
}

export async function confirmStartupBuild(update) {
  if (!update?.pending) return ok(null);
  await verifyBuildDictionary();
  const result = await requestBuildWorker("client-build-confirm", {
    buildId:update.active.id, manifestHash:update.active.manifestHash, trialId:update.trialId,
  });
  return result?.ok ? ok(null) : {...fail("更新後の起動を確定できませんでした。"),
    startupCode:"CLIENT_BUILD_CONFIRMATION_FAILED"};
}

export async function rollbackStartupBuild(error) {
  if (!navigator.serviceWorker?.controller || typeof indexedDB === "undefined") return false;
  const state = await reorsgClientBuildState();
  const trialId = new URL(location.href).searchParams.get("client_trial");
  if (!trialId || state.pending?.id !== trialId) return false;
  const pageId = Number(document.querySelector('meta[name="client-build-id"]')?.content);
  if (state.pending.candidate?.id !== pageId) return false;
  const logged = reportError("CLIENT_BUILD_UPDATE_FAILED", {
    component:"distribution", operation:"rollback_client_build", exception:error.exception,
    detail:{stage:"verify_candidate_startup", path:error.path ?? "index.html",
      diagnostic:error.diagnostic, expected_build_id:state.pending.previousBuildId, actual_build_id:pageId,
      expected_sha256:state.pending.previousRevision, actual_sha256:state.pending.candidate.manifestHash,
      sw_state:navigator.serviceWorker.controller.state},
  });
  const rolledBack = await requestBuildWorker("client-build-rollback", {buildId:pageId, trialId});
  if (!rolledBack?.ok) return false;
  await logged;
  location.replace(new URL("./", location.href).href);
  return true;
}
