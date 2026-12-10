import {fail, ok} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";

export async function switchSceneBgm(view, name, signal) {
  const state = view.current;
  if (!state || state.disposed || typeof name !== "string" || signal?.aborted)
    return fail("Scene BGM request is unavailable");
  const selected = view.selectBgm(state.scene, name);
  if (!selected.ok) return selected;
  const request = state.bgmRequest = Symbol();
  state.pendingBgmReference = selected.value;
  const isCurrent = () => view.current === state && !state.disposed &&
    state.bgmRequest === request && !signal?.aborted;
  try {
    const resource = await prepareSceneAudio(state, selected.value);
    if (!isCurrent()) return fail("Scene BGM request is stale");
    if (!resource) return fail(state.audioErrors?.get(selected.value)?.message ?? "Scene BGM is unavailable");
    const prepared = await view.audio?.prepareBgmPlayback?.(resource);
    if (!isCurrent()) {
      prepared?.dispose();
      return fail("Scene BGM request is stale");
    }
    const playing = await view.audio?.play(resource, "bgm", prepared, isCurrent) ?? ok(null);
    if (isCurrent() && (playing.ok || playing.error === "permission_pending")) state.bgmReference = selected.value;
    return playing;
  } catch (error) {
    return fail(error.message ?? error);
  } finally {
    if (state.bgmRequest === request) state.pendingBgmReference = null;
  }
}

export function playSceneAudio(view, state, reference, kind) {
  const isCurrent = () => view.current === state && !state.disposed;
  return prepareSceneAudio(state, reference)?.then(resource => {
    if (!isCurrent()) return;
    if (resource) return view.audio?.play(resource, kind, null, isCurrent);
    const error = state.audioErrors?.get(reference);
    if (error && error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError") {
      reportError(error.supportCode ?? "SCENE_AUDIO_PREPARATION_FAILED", {
        component:"scene", operation:"prepare_audio", exception:error, occurrence:error,
        detail:{stage:"prepare_audio", data_type:kind, diagnostic:"scene_audio_preparation_failed"},
      });
    }
  }).catch(error => {
    if (isCurrent()) view.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED");
  });
}

export function prepareSceneAudio(state, reference) {
  if (state.disposed) return;
  if (state.audio.has(reference)) return state.audio.get(reference);
  const dot = reference.indexOf(".");
  const kind = reference.slice(0, dot);
  if (kind !== "bgm" && kind !== "se") return;
  const data = state.scene.assets[kind]?.[reference.slice(dot + 1)];
  if (!data) return;
  state.audioReads ??= new Map();
  const reads = state.assets.trackAssetReads?.(state.signal);
  if (reads) state.audioReads.set(reference, reads);
  const signal = reads?.signal ?? state.signal;
  const current = () => !state.disposed && !signal?.aborted && state.audio.get(reference) === pending;
  const pending = Promise.resolve().then(() => {
    if (current()) return state.assets.audio({...data, useKind:kind, signal,
      ...(state.signal && {persistKey:false})});
  }).then(resource => {
    if (!current()) {
      resource?.dispose?.();
      return;
    }
    if (!resource) throw new Error("Scene audio resource is unavailable");
    state.ready.add(reference);
    return resource;
  }).catch(error => {
    if (!current()) return;
    state.audioErrors ??= new Map();
    state.audioErrors.set(reference, error);
  }).finally(() => reads?.finish());
  state.audio.set(reference, pending);
  return pending;
}

export function invalidateSceneAudio(state, path) {
  const invalidated = [];
  for (const [reference, reads] of state.audioReads ?? []) {
    if (!reads.paths.has(path)) continue;
    reads.cancel();
    state.audioReads.delete(reference);
    state.audio.get(reference)?.then(resource => resource?.dispose?.());
    state.audio.delete(reference);
    state.audioErrors?.delete(reference);
    state.ready.delete(reference);
    invalidated.push(reference);
  }
  return invalidated;
}

export function disposeSceneAudio(state) {
  for (const reads of state.audioReads?.values() ?? []) reads.cancel();
  for (const pending of state.audio.values()) pending.then(resource => resource?.dispose?.());
}
