import {boundary, fail, ok} from "../shared/io.js";
import {decodeScene} from "./scene-schema.js";

export function installSceneRetry(view, {runtime, distribution, sceneVersion, sceneAssets, wasm, current, showError, showSceneError}) {
  const sceneRetry = document.querySelector("#scene-retry");
  let sceneRequest = 0;
  const isCurrent = request => current() && request === sceneRequest;
  sceneRetry.hidden = true;
  const prepareSceneDictionaries = () => sceneAssets.dictionaryGenerationId === null
    ? boundary(() => sceneAssets.prepareDictionaries()) : ok(null);
  view.activate = async (reference, activationId) => {
    if (!current()) return ok(null);
    const state = view.current;
    if (runtime.questBattle?.stoppingWaveInput) return fail("Wave の終了処理中です。");
    const request = ++sceneRequest;
    sceneRetry.hidden = true;
    const available = await prepareSceneDictionaries();
    if (!available.ok) return available;
    if (view.current !== state) return ok(null);
    if (!isCurrent(request)) return fail("Scene操作が更新されました。");
    const result = await runtime.activate(reference, {
      activationId, version: sceneVersion, generation: sceneAssets.dictionaryGenerationId,
    });
    const name = result.retryScene;
    if (isCurrent(request) && name &&
        distribution.files.some(entry => entry.required_for === "scene" &&
          entry.path === "assets/scene/" + name + ".json")) {
      sceneRetry.hidden = false;
      sceneRetry.onclick = async () => {
        sceneRetry.disabled = true;
        try {
          const repaired = await distribution.repairScene(name, (bytes, scene) =>
            decodeScene(wasm, bytes, scene, {fatal: true}));
          if (!isCurrent(request)) return;
          if (!repaired.ok) {
            if (repaired.kind === "invalid_published_data") {
              sceneRetry.hidden = true;
              showSceneError(repaired.diagnostic, "PUBLISHED_SCENE_INVALID");
            } else {
              showError(repaired.error, "画面のデータを再取得できませんでした。", "SCENE_DOWNLOAD_FAILED");
            }
            return;
          }
          const available = await prepareSceneDictionaries();
          if (!isCurrent(request)) return;
          if (!available.ok) {
            showSceneError(available.error, available.code ?? "ASSET_DICTIONARY_UNAVAILABLE");
            return;
          }
          const entered = await runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId);
          if (!entered.ok) showSceneError(entered.error, entered.code);
          else {
            sceneRetry.hidden = true;
            document.querySelector("#error").hidden = true;
          }
        } catch (error) {
          if (isCurrent(request))
            showError(error, "画面の再読み込みを完了できませんでした。", "SCENE_RETRY_FAILED");
        } finally {
          sceneRetry.disabled = false;
        }
      };
    }
    return result;
  };
}
