import {boundary, fail, ok} from "../shared/io.js";
import {readActiveCacheName} from "./distribution-files.js";

const ACTIVATION_TIMEOUT_MS = 10000;

export async function activateInitialDistribution(control, activeUrl, journal, signal) {
  const {operation_id:operationId, base_active_revision:activeName, manifest_sha256:manifestHash} = journal;
  const logContext = {stage:"activate_service_worker", api:"service_worker",
    manifest_sha256:manifestHash, operation_id:operationId, has_active:activeName !== null};
  const workerResult = await boundary(async () => {
    const registration = await navigator.serviceWorker.register("./sw.js", {scope:"./", updateViaCache:"none"});
    await waitForWorker(signal);
    return registration.active;
  });
  if (!workerResult.ok) return {...workerResult, logContext, exception:workerResult.exception};
  const worker = workerResult.value;
  if (!worker) return {...fail("オフライン起動を有効にできませんでした"),
    diagnostic:"service_worker_inactive", logContext};
  if (await readActiveCacheName(control, activeUrl) !== activeName)
    return fail("保存済み配布の参照が変更されました。再試行してください。");
  const activated = await requestActivation(worker, journal.target_identity.version, operationId);
  return activated ? ok(null) : {...fail("オフライン保存の確定に失敗しました"),
    diagnostic:"service_worker_activation_failed", logContext};
}

export async function waitForWorker(signal) {
  if (!signal) return navigator.serviceWorker.ready;
  signal.throwIfAborted();
  let abort;
  try {
    await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
    })]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

export async function requestActivation(worker, version, operationId, replacement = false) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const deadline = Date.now() + ACTIVATION_TIMEOUT_MS;
    const timeout = setTimeout(() => {
      closeResponsePort();
      resolve(null);
    }, ACTIVATION_TIMEOUT_MS);
    function closeResponsePort() {
      clearTimeout(timeout);
      channel.port1.close();
    }
    channel.port1.onmessage = event => {
      closeResponsePort();
      resolve(event.data?.ok === true);
    };
    try {
      worker.postMessage({type:"activate", version, operationId, deadline, replacement}, [channel.port2]);
    } catch (error) {
      closeResponsePort();
      channel.port2.close();
      reject(error);
    }
  });
}
