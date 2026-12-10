import {boundary} from "../../shared/io.js";
import {checkPublishedClientBuild} from "../distribution/distribution-metadata.js";
import {fetchDictionaryPolicy, readDictionaryUpdatePreference} from "../dictionary/dictionary-update-policy.js";
import {checkDictionaryRelease} from "../dictionary/dictionary-release.js";

export const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 2500;

export function updateManifestChecks(active, manual, signal) {
  const build = boundary(() => checkPublishedClientBuild(active, signal));
  const policy = boundary(() => fetchDictionaryPolicy(signal));
  const dictionary = boundary(async () => {
    const settings = await policy;
    if (!settings.ok || !settings.value.ok) return {reason:"運営の辞書更新設定を確認できません。",
      failure:settings.ok ? settings.value : settings};
    if (!settings.value.value.enabled) return {reason:"運営が辞書更新を停止しています。"};
    if (!manual && !await readDictionaryUpdatePreference()) return {reason:"辞書の自動更新はオフです。"};
    signal?.throwIfAborted();
    const result = await checkDictionaryRelease(signal);
    return result.ok
      ? {version:result.value.manifest.dictionary_version, release:result.value}
      : {reason:"配布中の辞書を確認できません。", failure:result};
  });
  return [build, policy, dictionary];
}

export function checkForStartup(active, deadline) {
  const completed = [null, null, null];
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    const result = Promise.resolve(completed);
    return {ready:result, discovery:result};
  }
  const controller = new AbortController();
  let timer;
  let reachDeadline;
  const page = globalThis.window;
  const visibility = globalThis.document;
  const expired = () => performance.now() >= deadline;
  const checks = updateManifestChecks(active, false, controller.signal)
    .map((pending, index) => pending.then(result => {
      if (!controller.signal.aborted && !expired()) completed[index] = result;
    }));
  const timeout = new Promise(resolve => { reachDeadline = resolve; });
  const expire = () => {
    controller.abort();
    reachDeadline();
  };
  const checkDeadline = () => { if (expired()) expire(); };
  timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
  page?.addEventListener?.("pageshow", checkDeadline);
  visibility?.addEventListener?.("visibilitychange", checkDeadline);
  // Optional dictionary checks may continue in the background within the same deadline.
  const ready = Promise.race([checks[0], timeout]).then(() => completed.slice());
  const discovery = Promise.race([Promise.all(checks), timeout]).then(() => completed).finally(() => {
    clearTimeout(timer);
    page?.removeEventListener?.("pageshow", checkDeadline);
    visibility?.removeEventListener?.("visibilitychange", checkDeadline);
    controller.abort();
  });
  return {ready, discovery};
}
