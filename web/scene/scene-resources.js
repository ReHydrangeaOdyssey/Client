import {rustCore} from "../shared/rust-core.js";
import {fail, ok} from "../shared/io.js";
import {confirmPlistSpriteFiles} from "../graphics/plist-sprite.js";
import {confirmAnimationFiles} from "../graphics/animation-assets.js";
import {imageGeometry, windowGeometry} from "../graphics/scene-geometry.js";

export function imageStates(model) {
  if (model.kind === "button") return ["idle", "on push"];
  if (model.kind === "toggle button") return ["off", "on"];
  return ["normal"];
}

export function imageSource(model, state) {
  const source = state === "normal" ? model.data : model.data.state?.[state];
  if (!source || (state !== "normal" && !source.source && !source.uv))
    throw new Error("Missing image state: " + state);
  return source;
}

export async function confirmCriticalSceneFiles(scene, assets, signal) {
  signal?.throwIfAborted();
  const core = new (rustCore().SceneViewCore)();
  let snapshot;
  try {
    snapshot = JSON.parse(core.call("initialize", JSON.stringify([scene])));
  } finally {
    core.free();
  }
  if (!snapshot.ok) return {...snapshot, code:"SCENE_DATA_INVALID"};
  const models = new Map(snapshot.value.models);
  for (const ref of scene.critical) {
    signal?.throwIfAborted();
    let sources;
    const model = models.get(ref);
    try {
      if (model?.kind === "animation") sources = [model.data];
      else if (model) sources = imageStates(model).map(state => imageSource(model, state));
      else {
        const dot = ref.indexOf(".");
        sources = [scene.assets[ref.slice(0, dot)]?.[ref.slice(dot + 1)]];
      }
      for (const source of sources) {
        signal?.throwIfAborted();
        const path = source?.source?.plist ?? source?.file;
        if (typeof path !== "string") return {...fail(ref), code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        try {
          if (model?.kind === "animation") await confirmAnimationFiles(source, assets, signal);
          else if (source.source) await confirmPlistSpriteFiles(source.source, assets, signal);
          else await assets.file(path, {signal});
        } catch (error) {
          signal?.throwIfAborted();
          return {...fail(error.message), path:error.assetPath ?? path, code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      return {...fail(error.message), path:ref, code:"SCENE_DATA_INVALID"};
    }
  }
  signal?.throwIfAborted();
  return ok(null);
}

export async function loadSceneModel(view, state, model, assets) {
  const images = [];
  const sprites = new Map();
  let animation;
  let path = model.data.file;
  let committed = false;
  const cancelled = () => state.disposed || state.signal?.aborted;
  try {
    if (cancelled()) return;
    if (model.kind === "animation") {
      animation = await assets.animation(state.signal ? {...model.data, signal:state.signal} : model.data);
      if (cancelled()) return;
      view.renderer.prepareImages(animation.images);
      state.animations.add(animation);
      model.animation = animation;
    } else {
      for (const key of imageStates(model)) {
        const source = imageSource(model, key);
        path = source.source?.plist ?? source.file;
        const image = await assets.image(source, {signal:state.signal});
        images.push(image);
        if (cancelled()) return;
        const geometry = model.kind === "window" ? windowGeometry(image, model.data) : imageGeometry(image, source);
        sprites.set(key, {image, geometry});
      }
      view.renderer.prepareImages(images);
      for (const image of images) state.images.add(image);
      model.states = sprites;
    }
    state.ready.add(model.ref);
    committed = true;
  } catch (error) {
    if (cancelled()) return;
    model.error = String(error?.message ?? error);
    model.loadFailure = {exception:error, path:error?.assetPath ?? path, supportCode:error?.supportCode};
    if (!state.disposed && view.current === state && view.presentation(state).get(model.ref))
      view.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED");
  } finally {
    if (!committed) {
      for (const image of images) {
        view.renderer.release(image);
        image.close?.();
      }
      if (animation) {
        for (const image of animation.images) view.renderer.release(image);
        animation.dispose();
      }
    }
  }
  if (view.current === state && !state.disposed) view.refresh();
}

export function prepareSceneAudio(state, reference) {
  if (state.disposed) return;
  if (state.audio.has(reference)) return state.audio.get(reference);
  const dot = reference.indexOf(".");
  const kind = reference.slice(0, dot);
  if (kind !== "bgm" && kind !== "se") return;
  const data = state.scene.assets[kind]?.[reference.slice(dot + 1)];
  if (!data) return;
  const pending = Promise.resolve().then(() => {
    if (!state.disposed && !state.signal?.aborted) return state.assets.audio(state.signal
      ? {...data, useKind:kind, signal:state.signal, persistKey:false} : {...data, useKind:kind});
  }).then(resource => {
    if (state.disposed || state.signal?.aborted) {
      resource?.dispose?.();
      return;
    }
    if (!resource) throw new Error("Scene audio resource is unavailable");
    state.ready.add(reference);
    return resource;
  }).catch(error => {
    state.audioErrors ??= new Map();
    state.audioErrors.set(reference, error);
  });
  state.audio.set(reference, pending);
  return pending;
}

export function disposeSceneResources(state, renderer) {
  for (const image of state.images) {
    renderer.release(image);
    image.close?.();
  }
  state.images.clear();
  for (const animation of state.animations) {
    for (const image of animation.images) renderer.release(image);
    animation.dispose();
  }
  state.animations.clear();
  for (const pending of state.audio.values()) pending.then(resource => resource?.dispose?.());
}
