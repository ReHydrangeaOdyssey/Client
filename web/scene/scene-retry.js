import {boundary, fail, ok} from "../shared/io.js";
import {decodeScene} from "./scene-schema.js";

export function installSceneRetry(view, {runtime, distribution, sceneVersion, sceneAssets, wasm, current, showError, showSceneError}) {
  const sceneRetry = document.querySelector("#scene-retry");
  const notice = document.querySelector("#scene-repair-status");
  let sceneRequest = 0;
  const isCurrent = request => current() && request === sceneRequest;
  const resetRepair = () => {
    sceneRetry.hidden = notice.hidden = true;
    sceneRetry.onclick = null;
  };
  resetRepair();
  const onCommit = view.onCommit;
  view.onCommit = name => {
    resetRepair();
    onCommit(name);
  };
  function offerRepair(result, request, state) {
    const name = result.retryScene;
    const repairCurrent = () => isCurrent(request) && view.current === state;
    if (repairCurrent() && name &&
        distribution.files.some(entry => (entry.required_for === "scene" || entry.kind === "scene_json") &&
          entry.path === "assets/scene/" + name + ".json")) {
      sceneRetry.hidden = false;
      sceneRetry.onclick = async () => {
        if (!repairCurrent() || sceneRetry.disabled) return;
        sceneRetry.disabled = true;
        try {
          const repaired = await distribution.repairScene(name, (bytes, scene) =>
            decodeScene(wasm, bytes, scene, {fatal: true}));
          if (!repairCurrent()) return;
          if (!repaired.ok) {
            if (repaired.kind === "invalid_published_data") {
              sceneRetry.hidden = true;
              showSceneError(repaired.error, "PUBLISHED_SCENE_INVALID", repaired);
            } else {
              showError({error:repaired.error, path:repaired.path, diagnostic:repaired.diagnostic},
                "画面のデータを再取得できませんでした。", "SCENE_DOWNLOAD_FAILED");
            }
            return;
          }
          resetRepair();
          document.querySelector("#error").hidden = true;
          notice.textContent = "画面データを再取得しました。元の操作をもう一度行ってください。";
          notice.hidden = false;
        } catch (error) {
          if (repairCurrent())
            showError(error, "画面の再読み込みを完了できませんでした。", "SCENE_RETRY_FAILED");
        } finally {
          sceneRetry.disabled = false;
        }
      };
    }
  }
  const prepareSceneDictionaries = () => sceneAssets.dictionaryGenerationId === null
    ? boundary(() => sceneAssets.prepareDictionaries()) : ok(null);
  view.activate = async (reference, activationId) => {
    if (!current()) return ok(null);
    const state = view.current;
    if (runtime.questBattle?.stoppingWaveInput) return fail("Wave の終了処理中です。");
    const request = ++sceneRequest;
    resetRepair();
    const available = await prepareSceneDictionaries();
    if (!isCurrent(request) || view.current !== state) return ok(null);
    if (!available.ok) return {...available, path:available.exception?.assetPath,
      code:available.code ?? "ASSET_DICTIONARY_UNAVAILABLE",
      dictionaryRepair:state?.scene?.scene === "title"};
    const attempted = await boundary(() => runtime.activate(reference, {
      activationId, version: sceneVersion, generation: sceneAssets.dictionaryGenerationId,
    }));
    if (!isCurrent(request)) return ok(null);
    const result = attempted.ok ? attempted.value : attempted;
    offerRepair(result, request, state);
    return result;
  };
  return async action => {
    if (!current()) return fail("Scene操作が更新されました。");
    const request = ++sceneRequest;
    const state = view.current;
    resetRepair();
    const result = await action();
    offerRepair(result, request, state);
    return result;
  };
}
