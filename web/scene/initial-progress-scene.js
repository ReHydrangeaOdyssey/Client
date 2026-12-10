import {AudioSystem} from "../audio/audio-system.js";
import {WebGLRenderer} from "../graphics/webgl-renderer.js";
import {boundary, fail, ok} from "../shared/io.js";
import {SceneAssets} from "./scene-assets.js";
import {SceneRuntime} from "./scene-runtime.js";
import {SceneView} from "./scene-view.js";

export async function displayInitialProgressScene(wasm, {canvas, indexBytes, index, sceneBytes, version, dictionary, onError}) {
  const sceneName = "scene_downloading";
  const audio = new AudioSystem(onError);
  let renderer, view;
  let displaying = false;
  const missingPaths = new Set();
  const dispose = () => {
    try {
      if (view) view.destroy();
      else renderer?.destroy();
    } finally {
      audio.destroy();
      canvas.hidden = true;
    }
  };
  try {
    const attempted = await boundary(async () => {
      const sceneIndex = index ?? JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(indexBytes));
      const source = new SceneAssets({
        audioDecoder:(data, assets) => audio.prepare({...data,persistKey:false}, assets),
        onUnavailableAsset:path => missingPaths.add(path),
      });
      const assets = dictionary ? await source.forDictionaryGeneration(dictionary) : await source.forLockedDictionary();
      canvas.hidden = false;
      renderer = new WebGLRenderer(canvas, onError);
      view = new SceneView(renderer, assets, {audio, onError});
      const runtime = new SceneRuntime(wasm, view, name =>
        name === sceneName ? ok(sceneBytes) : fail("初回準備用Sceneだけを読み込めます。"));
      const indexed = runtime.setIndex(sceneIndex);
      if (!indexed.ok) return indexed;
      return runtime.transition(sceneName, version, assets.dictionaryGenerationId);
    });
    const result = attempted.ok ? attempted.value : attempted;
    if (!result.ok) return {...result, missingPaths};
    displaying = true;
    return ok(dispose);
  } finally {
    if (!displaying) dispose();
  }
}
