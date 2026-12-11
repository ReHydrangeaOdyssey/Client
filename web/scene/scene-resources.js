import {rustCore} from "../shared/rust-core.js";
import {fail, ok} from "../shared/io.js";
import {confirmPlistSpriteFiles} from "../graphics/plist-sprite.js";
import {confirmAnimationFiles} from "../graphics/animation-assets.js";
import {imageGeometry, windowGeometry} from "../graphics/scene-geometry.js";

export function imageSource(model, state) {
  const source = state === "normal" ? model.data : model.data.state?.[state];
  if (!source || (state !== "normal" && !source.source && !source.uv))
    throw new Error("Missing image state: " + state);
  return source;
}

export function prepareCriticalSceneCheck(scene) {
  const core = new (rustCore().SceneViewCore)();
  let snapshot;
  try {
    snapshot = JSON.parse(core.call("initialize", JSON.stringify([scene])));
  } finally {
    core.free();
  }
  if (!snapshot.ok) {
    return async () => ({...snapshot, code:"SCENE_DATA_INVALID"});
  }
  const models = new Map(snapshot.value.models);
  return (references, assets, signal) => confirmCriticalReferences(scene, models, references, assets, signal);
}

export async function confirmCriticalSceneFiles(scene, assets, signal) {
  signal?.throwIfAborted();
  return prepareCriticalSceneCheck(scene)(scene.critical, assets, signal);
}

async function confirmCriticalReferences(scene, models, references, assets, signal) {
  for (const ref of references) {
    signal?.throwIfAborted();
    let sources;
    const model = models.get(ref);
    try {
      if (model?.kind === "animation") sources = [model.data];
      else if (model) sources = model.imageStates.map(state => imageSource(model, state));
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
          return {...fail(error.message), exception:error, path:error.assetPath ?? path,
            code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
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
  const reads = assets.trackAssetReads?.(state.signal);
  model.assetReads = reads;
  const signal = reads?.signal ?? state.signal;
  const cancelled = () => state.disposed || signal?.aborted;
  try {
    if (cancelled()) return;
    if (model.kind === "animation") {
      animation = await assets.animation(signal ? {...model.data, signal} : model.data);
      if (cancelled()) return;
      view.renderer.prepareImages(animation.images);
      state.animations.add(animation);
      model.animation = animation;
    } else {
      for (const key of model.imageStates) {
        const source = imageSource(model, key);
        path = source.source?.plist ?? source.file;
        const image = await assets.image(source, {signal});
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
      view.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED",
        {...model.loadFailure, reference:model.ref, scene:state.scene.scene});
  } finally {
    reads?.finish();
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
  if (view.current === state && !state.disposed) {
    try {
      view.refresh();
    } catch (exception) {
      view.onError(exception.message, "GRAPHICS_DRAW_FAILED",
        {exception, path, reference:model.ref, scene:state.scene.scene});
    }
  }
}

export function invalidateSceneModel(state, model, renderer) {
  model.assetReads?.cancel();
  if (model.animation) {
    for (const image of model.animation.images) renderer.release(image);
    state.animations.delete(model.animation);
    model.animation.dispose();
    model.animation = null;
  }
  for (const {image} of model.states.values()) {
    renderer.release(image);
    state.images.delete(image);
    image.close?.();
  }
  model.states.clear();
  state.ready.delete(model.ref);
  model.pending = null;
  model.error = null;
  model.loadFailure = null;
}

export function disposeSceneVisuals(state, renderer) {
  for (const model of state.models.values()) model.assetReads?.cancel();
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
}
