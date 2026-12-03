import {ServerRuntime} from "./api/server-runtime.js";
import {AudioSystem} from "./audio/audio-system.js";
import {SceneRuntime} from "./scene/scene-runtime.js";
import {SceneView} from "./scene/scene-view.js";
import {SceneAssets} from "./scene/scene-assets.js";
import {WebGLRenderer} from "./graphics/webgl-renderer.js";
import {validateStaticSources} from "./data/data-validation.js";
import {boundary, fetchBytes, fail, ok} from "./shared/io.js";
import {prepareDistribution} from "./data/distribution.js";
import {GameAssets} from "./data/game-assets.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {QuestPresentation} from "./quest/quest-presentation.js";
import {setRustCore} from "./shared/rust-core.js";

const message = document.querySelector("#message");
const retry = document.querySelector("#retry");
let starting = false;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;

export function currentRuntime() { return activeRuntime; }

async function initialize(networkOnly = false) {
  if (starting) return;
  starting = true;
  retry.hidden = true;
  message.textContent = "起動用データを確認しています…";
  const result = await boundary(() => start(networkOnly));
  const outcome = result.ok ? result.value : result;
  if (!outcome.ok) {
    message.textContent = outcome.error;
    retry.textContent = outcome.kind === "corrupt"
      ? "データを再ダウンロード" : "再試行";
    retry.hidden = false;
  }
  starting = false;
}

async function start(networkOnly) {
  if (!window.isSecureContext || !navigator.storage?.getDirectory || !navigator.serviceWorker)
    return fail("HTTPSとオフライン保存に対応したブラウザーで開いてください。");
  const wasm = await import("./pkg/reorsg_client.js");
  await wasm.default();
  setRustCore(wasm);
  const distribution = await prepareDistribution({networkOnly,
    validateCandidate: files => validateStaticSources(wasm, files)});
  if (!distribution.ok) return distribution;
  const configBytes = await fetchBytes("runtime_config.json");
  if (!configBytes.ok) return configBytes;
  const config = JSON.parse(new TextDecoder().decode(configBytes.value));
  if (!config.entry_scene)
    return fail("配信中の起動設定に開始Sceneがありません。assets/sceneへの配置後、テスト起動ツールで再ビルドしてください。再ビルド済みなら、別ポートで古いオフライン保存の影響を切り分けてください。");
  const indexBytes = await fetchBytes("assets/scene/scene_index.json");
  if (!indexBytes.ok) return indexBytes;
  activeRuntime?.server.destroy();
  activeRuntime = null;
  activeView?.destroy();
  activeAudio?.destroy();
  const showError = text => {
    const error = document.querySelector("#error");
    error.textContent = text; error.hidden = false;
  };
  const renderer = new WebGLRenderer(document.querySelector("#scene"), showError);
  const audio = new AudioSystem(showError);
  activeAudio = audio;
  const view = new SceneView(renderer, new SceneAssets({audioDecoder:(data,assets)=>audio.prepare(data,assets)}), {
    audio,
    setLoading: value => { document.querySelector("#loading").hidden = !value; },
    onError: showError,
    isCurrent: ticket => ticket.version === distribution.value.version,
  });
  activeView = view;
  const runtime = new SceneRuntime(wasm, view);
  runtime.questPresentation = new QuestPresentation();
  document.addEventListener("visibilitychange", () => runtime.questPresentation.setForeground(!document.hidden));
  window.addEventListener("pagehide", () => runtime.questPresentation.setForeground(false));
  window.addEventListener("pageshow", () => runtime.questPresentation.setForeground(!document.hidden));
  runtime.questPresentation.setForeground(!document.hidden);
  runtime.gameAssets = new GameAssets(wasm, config.game_assets);
  runtime.questParty = new QuestPartyStorage(text => runtime.gameAssets.validateQuestParty(text));
  const dataRetry = document.querySelector("#game-data-retry");
  const showDataStatus = result => {
    if (activeRuntime !== runtime) return;
    const status = document.querySelector("#game-data-status");
    status.textContent = result.ok ? "" : result.error;
    status.hidden = result.ok;
    dataRetry.hidden = result.ok || !config.game_assets;
  };
  const prepareGameData = async redownload => {
    dataRetry.disabled = true;
    try {
      showDataStatus(await runtime.gameAssets.prepare({redownload}));
      runtime.questPartyState = await runtime.questParty.read();
      if (!runtime.questPartyState.ok) showError(runtime.questPartyState.error);
    }
    finally { if (activeRuntime === runtime) dataRetry.disabled = false; }
  };
  dataRetry.onclick = () => prepareGameData(true);
  view.activate = (reference, activationId) => runtime.activate(reference, {
    activationId, version: distribution.value.version, generation: 0,
  });
  const indexed = await runtime.setIndex(JSON.parse(new TextDecoder().decode(indexBytes.value)));
  if (!indexed.ok) { view.destroy(); activeView = null; return indexed; }
  const entered = await runtime.transition(config.entry_scene, distribution.value.version, 0);
  if (!entered.ok) { view.destroy(); activeView = null; return entered; }
  runtime.server = new ServerRuntime(wasm, config);
  activeRuntime = runtime;
  document.querySelector("#startup").hidden = true;
  // Quest-only acquisition must not hold the home Scene behind an unavailable distribution.
  void prepareGameData(false);
  return ok(runtime);

}

retry.addEventListener("click", () => initialize(true));
initialize();
