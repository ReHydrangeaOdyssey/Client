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

export async function confirmCriticalSceneFiles(scene, assets) {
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
        const path = source?.source?.plist ?? source?.file;
        if (typeof path !== "string") return {...fail(ref), code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        try {
          if (model?.kind === "animation") await confirmAnimationFiles(source, assets);
          else if (source.source) await confirmPlistSpriteFiles(source.source, assets);
          else await assets.file(path);
        } catch (error) {
          return {...fail(error.message), path:error.assetPath ?? path, code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
    } catch (error) {
      return {...fail(error.message), path:ref, code:"SCENE_DATA_INVALID"};
    }
  }
  return ok(null);
}

export async function loadSceneModel(view, state, model, assets) {
  try {
    if (model.kind === "animation") {
      const animation = await assets.animation(model.data);
      if (state.disposed) {
        animation.dispose();
        return;
      }
      state.animations.add(animation);
      view.renderer.prepareImages(animation.images);
      model.animation = animation;
      state.ready.add(model.ref);
      if (view.current === state) view.refresh();
      return;
    }

    for (const key of imageStates(model)) {
      const source = imageSource(model, key);
      const image = await assets.image(source);
      if (state.disposed) {
        image.close?.();
        return;
      }
      state.images.add(image);
      const geometry = model.kind === "window" ? windowGeometry(image, model.data) : imageGeometry(image, source);
      view.renderer.prepareImages([image]);
      model.states.set(key, {image, geometry});
    }
    state.ready.add(model.ref);
  } catch (error) {
    model.error = error.message;
    if (view.current === state) view.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED");
  }
  if (view.current === state && !state.disposed) view.refresh();
}

export function queueSceneAudio(state, assets, critical) {
  for (const kind of ["bgm", "se"]) {
    for (const [name, data] of Object.entries(state.scene.assets[kind])) {
      const ref = kind + "." + name;
      if (critical && !critical.has(ref)) continue;
      const pending = assets.audio(data).then(resource => {
        if (state.disposed) {
          resource.dispose?.();
          return;
        }
        state.ready.add(ref);
        return resource;
      }).catch(error => {
        state.audioErrors ??= new Map();
        state.audioErrors.set(ref, error);
      });
      state.audio.set(ref, pending);
    }
  }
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
