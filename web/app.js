import {ServerRuntime} from "./api/server-runtime.js";
import {AudioSystem} from "./audio/audio-system.js";
import {SceneRuntime} from "./scene/scene-runtime.js";
import {SceneView} from "./scene/scene-view.js";
import {SceneAssets} from "./scene/scene-assets.js";
import {WebGLRenderer} from "./graphics/webgl-renderer.js";
import {validateStaticSources} from "./data/data-validation.js";
import {boundary, fail, ok} from "./shared/io.js";
import {storageError, userError} from "./shared/user-error.js";
import {prepareDistribution} from "./data/distribution.js";
import {GameAssets} from "./data/game-assets.js";
import {CHARACTER_FALLBACK} from "./data/asset-source.js";
import {expectedDictionaryDigests} from "./data/asset-source.js";
import {activateDictionaryGeneration, prepareDictionaryGeneration, repairActiveDictionaryGeneration} from "./data/dictionary-staging.js";
import {importSelectedAsset, listPendingAssets, recoverAssetOperations, resolvePendingAsset} from "./data/asset-operation-recovery.js";
import {countImportDirectory} from "./data/asset-import-directory.js";
import {generation as deletionGeneration, offlineTransaction} from "./data/offline-store.js";
import {checkOfflineDrawStorage, prepareOfflineEconomy} from "./data/offline-economy.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {discardUnavailableCheckpoint, readQuestRecovery} from "./quest/quest-storage.js";
import {QuestRewardView} from "./quest/quest-reward-view.js";
import {QuestStartSettings} from "./quest/quest-start-settings.js";
import {QuestPresentation} from "./quest/quest-presentation.js";
import {QuestVoiceController} from "./quest/quest-voice.js";
import {LocalDeletion} from "./data/local-deletion.js";
import {LocalDeletionUI} from "./data/local-deletion-ui.js";
import {setRustCore} from "./shared/rust-core.js";

const message = document.querySelector("#message");
const startupProgress = document.querySelector("#startup-progress");
const startupLoadingImage = document.querySelector("#startup-loading-image");
const startupProgressCount = document.querySelector("#startup-progress-count");
const retry = document.querySelector("#retry");
const recovery = document.querySelector("#recovery");
const assetRecoveryHelp = document.querySelector("#asset-recovery-help");
const assetRecoveryControls = document.querySelector("#asset-recovery-controls");
const redownload = document.querySelector("#redownload");
const dictionaryUnverified = document.querySelector("#dictionary-unverified");
const recoveryFiles = document.querySelector("#recovery-asset-files");
const recoveryFilePicker = document.querySelector("#recovery-asset-file-picker");
const recoveryFolder = document.querySelector("#recovery-asset-folder");
const pendingList = document.querySelector("#recovery-pending-list");
const importResult = document.querySelector("#recovery-import-result");
let starting = false;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;
let pendingDispose = null;
let recoveryAssets = null;
let importing = false;

export function currentRuntime() { return activeRuntime; }

const audioErrorMessages = {
  header_invalid: "音声ファイルの形式を確認できませんでした。",
  key_not_found: "この音声ファイルを再生するための復号鍵が見つかりませんでした。",
  decrypt_failed: "音声ファイルを復号できませんでした。",
  pcm_decode_failed: "音声ファイルを再生できる形式に変換できませんでした。",
  audio_output_failed: "音声を出力できませんでした。",
};

const sceneDataMessages = {
  ...audioErrorMessages,
  ASSET_DICTIONARY_MISSING: "画像や音声を読み込むための素材辞書がありません。",
  ASSET_DICTIONARY_READ_FAILED: "画像や音声を読み込むための素材辞書を開けませんでした。",
  ASSET_DICTIONARY_INVALID: "画像や音声を読み込むための素材辞書に問題があります。",
  ASSET_DICTIONARY_UNAVAILABLE: "画面に必要な画像や音声の情報を読み込めませんでした。",
  ASSET_DISTRIBUTION_UNCONFIGURED: "必要な素材の配信元が設定されていません。",
  SCENE_DATA_MISSING: "画面を表示するためのデータがありません。",
  SCENE_DATA_READ_FAILED: "画面のデータを読み込めませんでした。",
  SCENE_DATA_INVALID: "画面のデータを利用できません。ゲームデータを再ダウンロードしてください。",
  SCENE_INDEX_INVALID: "画面の一覧を読み込めませんでした。ゲームデータを再ダウンロードしてください。",
  SCENE_REQUIRED_ASSET_UNAVAILABLE: "画面に必要な画像や音声を読み込めませんでした。",
};

const importErrorMessages = {
  ASSET_IMPORT_EMPTY_FILE: "空のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_UNSUPPORTED: "この種類のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_CHECK_FAILED: "ファイルの内容を確認できませんでした。素材ファイルを確認してください。",
  ASSET_IMPORT_SELECTION_CHANGED: "選んだ素材や保存先の情報が変更されました。ファイルを選び直してください。",
};

function importFailure(failure, fallbackCode, fallbackMessage) {
  if (Object.hasOwn(importErrorMessages, failure.code))
    return userError(failure.code, importErrorMessages[failure.code], failure.error);
  return gameDataError(failure, fallbackCode, fallbackMessage);
}

function gameDataError(failure, fallbackCode, fallbackMessage) {
  const detail = {error: failure.error, path: failure.path, diagnostic: failure.diagnostic,
    blockers: failure.blockers};
  if (Object.hasOwn(sceneDataMessages, failure.code))
    return userError(failure.code, sceneDataMessages[failure.code], detail);
  if (failure.code === "QUEST_RUNTIME_UNAVAILABLE")
    return userError(failure.code, "このバージョンではクエストの戦闘を開始できません。", detail);
  switch (failure.code === "GAME_DATA_MISSING" ? "missing" : failure.kind) {
    case "corrupt":
      return userError(failure.dataType === "quest" ? "QUEST_DATA_CORRUPT" : "GAME_DATA_CORRUPT",
        failure.error, detail);
    case "missing":
      return userError("GAME_DATA_MISSING", "必要なゲームデータがありません。再ダウンロードしてください。", detail);
    case "network":
      return userError("GAME_DATA_DOWNLOAD_FAILED", "ゲームデータをダウンロードできませんでした。通信環境を確認してください。", detail);
    case "unsupported":
      return userError("GAME_DATA_UNSUPPORTED", "このゲームデータの形式には対応していません。", detail);
    case "deferred":
      return userError("GAME_DATA_UPDATE_DEFERRED",
        "進行中のクエストか未確認の報酬があるため、ゲームデータの切り替えを保留しています。", detail);
    default:
      return storageError(failure, fallbackCode, fallbackMessage, detail);
  }
}

async function initialize(networkOnly = false, allowSchemaOnly = false) {
  if (starting || importing) return;
  starting = true;
  recoveryAssets = null;
  recoveryFiles.disabled = true;
  recoveryFilePicker.disabled = true;
  recoveryFolder.disabled = true;
  pendingList.disabled = true;
  document.querySelector("#startup").hidden = false;
  if (startupLoadingImage) startupLoadingImage.hidden = false;
  recovery.hidden = true;
  assetRecoveryHelp.hidden = true;
  assetRecoveryControls.hidden = true;
  dictionaryUnverified.hidden = true;
  message.textContent = "起動用データを確認しています…";
  const result = await boundary(() => start(networkOnly, allowSchemaOnly));
  if (startupLoadingImage) startupLoadingImage.hidden = true;
  if (startupProgress) startupProgress.hidden = true;
  if (startupProgressCount) startupProgressCount.hidden = true;
  const outcome = result.ok ? result.value : result;
  if (!outcome.ok) {
    activeRuntime?.server?.destroy();
    const dispose=pendingDispose??activeRuntime?.disposeLocalControllers;
    dispose?.();pendingDispose=null;activeRuntime=null;
    activeView?.destroy();activeView=null;
    activeAudio?.destroy();activeAudio=null;
    document.querySelector("#loading").hidden=true;
    message.textContent = gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
      outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
    redownload.disabled=!window.isSecureContext||!navigator.storage?.getDirectory;
    const canImport = recoveryAssets !== null;
    assetRecoveryControls.hidden = assetRecoveryHelp.hidden = !canImport;
    recoveryFiles.disabled = recoveryFilePicker.disabled = pendingList.disabled = !canImport;
    const canSelectFolder = canImport && typeof window.showDirectoryPicker === "function";
    recoveryFolder.hidden = recoveryFolder.disabled = !canSelectFolder;
    recovery.hidden = false;
  }
  starting = false;
}

async function start(networkOnly, allowSchemaOnly) {
  if (!window.isSecureContext || !navigator.storage?.getDirectory || !navigator.serviceWorker)
    return {...fail("Missing secure context, local file storage or Service Worker support"),
      startupCode: "BROWSER_UNSUPPORTED",
      startupMessage: "オフライン保存に対応したブラウザーで、HTTPSのアドレスを開いてください。"};
  const wasmAttempt = await boundary(async () => {
    const module = await import("./pkg/reorsg_client.js");
    await module.default();
    return module;
  });
  if (!wasmAttempt.ok) return {...wasmAttempt,
    startupCode: "WASM_INITIALIZE_FAILED",
    startupMessage: "ゲームの実行に必要な WebAssembly を読み込めませんでした。ページを再読み込みしてください。"};
  const wasm = wasmAttempt.value;
  setRustCore(wasm);
  const localRecovery = await boundary(recoverAssetOperations);
  if (!localRecovery.ok) return {...localRecovery,
    startupCode: "LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage: "ブラウザーに保存した素材の状態を確認できませんでした。ページを再読み込みしてください。"};
  recoveryAssets = new SceneAssets();
  const distribution = await prepareDistribution({networkOnly,
    clientBuildId: document.querySelector('meta[name="client-build-id"]')?.content || null,
    validateCandidate: (files, unavailable, scenePaths) =>
      validateStaticSources(wasm, files, unavailable, scenePaths),
    onProgress(task, completed, total) {
      message.textContent = task;
      startupProgress.hidden = false;
      startupProgressCount.hidden = total === null;
      if (total === null) {
        startupProgress.removeAttribute("value");
      } else {
        startupProgress.max = total;
        startupProgress.value = completed;
        startupProgressCount.textContent = `${completed} / ${total}`;
      }
    },
  });
  if (!distribution.ok) return distribution;
  const {runtimeConfig: config, sceneIndex, gameAssetsSource: source} = distribution.value;
  if (config.local_asset_source === true) recoveryAssets = null;
  if (config.entry_scene !== "title")
    return {...fail("The startup scene is not title"),
      startupCode: "STARTUP_SCENE_INVALID",
      startupMessage: "起動用の画面設定に問題があります。ゲームデータを再ダウンロードしてください。"};
  activeRuntime?.server.destroy();
  activeRuntime?.disposeLocalControllers();
  activeRuntime = null;
  activeView?.destroy();
  activeAudio?.destroy();
  const showError = (detail, text = "画面を表示できませんでした。", code = "SCENE_DISPLAY_FAILED") => {
    const error = document.querySelector("#error");
    error.textContent = userError(code, text, detail); error.hidden = false;
  };
  const sceneErrors = {
    ...sceneDataMessages,
    SCENE_ACTION_FAILED: "画面の操作を完了できませんでした。",
    SCENE_ASSET_LOAD_FAILED: "画面の画像を読み込めませんでした。",
    AUDIO_PLAYBACK_FAILED: "音声を再生できませんでした。",
    VIDEO_PLAYBACK_FAILED: "動画を再生できませんでした。",
    GRAPHICS_INTERRUPTED: "画面の描画が一時的に中断されました。",
    GRAPHICS_RESTORE_FAILED: "画面の描画を再開できませんでした。",
    GRAPHICS_DRAW_FAILED: "ゲーム画面を描画できませんでした。",
    SCENE_ANIMATION_FAILED: "画面のアニメーションを続けられませんでした。",
  };
  const showSceneError = (detail, code) => {
    if (Object.hasOwn(sceneErrors, code)) showError(detail, sceneErrors[code], code);
    else showError(detail);
  };
  const rendering = await boundary(() => new WebGLRenderer(document.querySelector("#scene"), showSceneError));
  if (!rendering.ok) return {...rendering,
    startupCode: rendering.code ?? "GRAPHICS_INITIALIZE_FAILED",
    startupMessage: rendering.code === "GRAPHICS_UNSUPPORTED"
      ? "このブラウザーではゲーム画面を描画できません。WebGL 2 に対応したブラウザーでお試しください。"
      : "ゲーム画面の描画を開始できませんでした。"};
  const renderer = rendering.value;
  const audio = new AudioSystem((detail, code) =>
    showError(detail, audioErrorMessages[code] ?? "音声を再生できませんでした。", code ?? "AUDIO_PLAYBACK_FAILED"));
  activeAudio = audio;
  const sceneAssets = new SceneAssets({localAssetSource:config.local_asset_source===true,
    audioDecoder:(data,assets)=>audio.prepare(data,assets)});
  const view = new SceneView(renderer, sceneAssets, {
    audio,
    setLoading: value => { document.querySelector("#loading").hidden = !value; },
    onError: showSceneError,
    isCurrent: ticket => ticket.version === distribution.value.version
      && ticket.generation === sceneAssets.dictionaryGenerationId,
  });
  activeView = view;
  const runtime = new SceneRuntime(wasm, view, distribution.value.readScene);
  const {deletion,deletionUI,notifyDictionaryActivation}=installLocalControllers(runtime,view,audio,showError);
  pendingDispose=runtime.disposeLocalControllers;
  runtime.gameAssets = new GameAssets(wasm, source, distribution.value.version,
    () => runtime.server?.session.state.player_id ?? null);
  runtime.questParty = new QuestPartyStorage(text => runtime.gameAssets.validateQuestParty(text));
  const dataRetry = document.querySelector("#game-data-retry");
  const dataTask = document.querySelector("#game-data-task");
  const dataProgress = document.querySelector("#game-data-progress");
  const dataProgressCount = document.querySelector("#game-data-progress-count");
  const drawResult = document.querySelector("#offline-draw-result");
  const inventoryRetry = document.querySelector("#offline-inventory-retry");
  const itemBalances = document.querySelector("#offline-item-balances");
  itemBalances.open = false;
  itemBalances.hidden = true;
  itemBalances.ontoggle = () => {
    if (itemBalances.open && activeRuntime === runtime) void showOfflineItemBalances(runtime);
  };
  drawResult.hidden = true;
  drawResult.open = false;
  inventoryRetry.disabled = false;
  let economyRefresh = null;
  const refreshOfflineEconomy = () => {
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    economyRefresh = (async () => {
      const initializeEconomy = runtime.gameAssets.hasPublishedCandidate
        ? () => runtime.gameAssets.initialEconomyState() : null;
      const economy = await boundary(() => prepareOfflineEconomy(initializeEconomy));
      if (economy.ok && economy.value === null) return;
      if (activeRuntime !== runtime) return;
      runtime.offlineEconomy = economy;
      if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
      showOfflineDraw(drawResult, economy);
      if (itemBalances.open) void showOfflineItemBalances(runtime);
    })().finally(() => {
      economyRefresh = null;
      if (activeRuntime === runtime) inventoryRetry.disabled = false;
    });
    return economyRefresh;
  };
  const drawControls = installOfflineDrawControls(
    runtime, drawResult, refreshOfflineEconomy, () => activeRuntime === runtime,
  );
  inventoryRetry.onclick = async () => {
    const refreshed = await boundary(async () => {
      await refreshOfflineEconomy();
      await drawControls.refresh();
    });
    if (!refreshed.ok && activeRuntime === runtime) {
      showError(refreshed.error, "所持データの確認を完了できませんでした。", "INVENTORY_REFRESH_FAILED");
    }
  };
  let resumeCandidate = null;
  const questRecoveryPanel = document.querySelector("#offline-quest-recovery");
  const questRecoveryStatus = document.querySelector("#offline-quest-recovery-status");
  const questRecoveryRetry = document.querySelector("#offline-quest-recovery-retry");
  const questRecoveryDelete = document.querySelector("#offline-quest-recovery-delete");
  questRecoveryPanel.hidden = true;
  questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
  const canDiscardQuestData = result =>
    ["corrupt", "unsupported"].includes(result?.kind) && typeof result.checkpointDigest === "string";
  const showQuestRecovery = result => {
    runtime.questRecovery = result;
    questRecoveryPanel.hidden = !["corrupt", "unsupported", "missing"].includes(result?.kind);
    questRecoveryStatus.textContent = "";
    if (!questRecoveryPanel.hidden) {
      if (result.kind === "missing") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_DATA_MISSING",
          "クエストの再開に必要なゲームデータがそろっていません。", result);
      } else if (result.diagnostic === "battle_runtime_restore_unavailable") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_RUNTIME_UNAVAILABLE",
          "このバージョンでは戦闘の続きから再開できません。", result.error);
      } else if (result.kind === "unsupported") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_UNSUPPORTED",
          "この形式のクエスト再開データには対応していません。", result.error);
      } else {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_UNAVAILABLE",
          "再開データを利用できません。", result.error);
      }
    }
    questRecoveryDelete.hidden = !canDiscardQuestData(result);
  };
  const verifyQuestResume = async () => {
    const candidate = resumeCandidate;
    if (!candidate) return;
    const verified = await runtime.gameAssets.verifyQuestCheckpoint(candidate.value.checkpoint);
    if (activeRuntime !== runtime || resumeCandidate !== candidate) return;
    showQuestRecovery(verified.ok ? candidate : {
      ...verified, kind: ["unsupported", "missing"].includes(verified.kind) ? verified.kind : "corrupt",
      checkpointDigest: verified.kind === "unsupported" ? undefined : candidate.checkpointDigest,
    });
  };
  const showDataStatus = result => {
    if (activeRuntime !== runtime) return;
    const status = document.querySelector("#game-data-status");
    const failures = result.failures ?? [result];
    status.textContent = result.ok ? "" : [...new Set(failures.map(failure =>
      gameDataError(failure, "GAME_DATA_LOAD_FAILED", "ゲームデータを読み込めませんでした。")))].join("\n");
    status.hidden = result.ok;
    dataRetry.hidden = result.ok || source === null;
  };
  const prepareGameData = async redownload => {
    dataRetry.disabled = true;
    try {
      showDataStatus(await runtime.gameAssets.prepare({redownload, onProgress(task, completed, total) {
        if (activeRuntime !== runtime) return;
        dataTask.textContent = task;
        dataTask.hidden = dataProgress.hidden = false;
        dataProgressCount.hidden = total === null;
        if (total === null) dataProgress.removeAttribute("value");
        else {
          dataProgress.max = total;
          dataProgress.value = completed;
          dataProgressCount.textContent = `${completed} / ${total}`;
        }
      }}));
      if (activeRuntime === runtime) await verifyQuestResume();
      if (activeRuntime === runtime && runtime.gameAssets.hasPublishedCandidate) {
        await refreshOfflineEconomy();
        await drawControls.refresh();
      }
      if (activeRuntime !== runtime) return;
      runtime.questPartyState = await runtime.questParty.read();
      if (!runtime.questPartyState.ok) {
        const {error, code} = runtime.questPartyState;
        const messages = {
          QUEST_PARTY_SCHEMA_UNSUPPORTED: "保存したクエストの編成は、このバージョンでは使えない形式です。",
          QUEST_PARTY_MASTER_UNAVAILABLE: "保存した編成を確認するためのゲームデータがそろっていません。",
          QUEST_PARTY_INVALID: "保存したクエストの編成の内容を確認できませんでした。",
        };
        if (Object.hasOwn(messages, code)) showError(error, messages[code], code);
        else showError(error, "保存したクエストの編成を読み込めませんでした。", "QUEST_PARTY_READ_FAILED");
      }
    } catch (error) {
      showDataStatus(fail(error?.message ?? error));
    }
    finally {
      if (activeRuntime === runtime) {
        dataRetry.disabled = false;
        dataTask.hidden = dataProgress.hidden = dataProgressCount.hidden = true;
      }
    }
  };
  dataRetry.onclick = () => prepareGameData(true);
  const rewardView = new QuestRewardView(document.querySelector("#offline-quest-reward"), () => {
    void restoreQuest().then(restored => {
      if (restored && activeRuntime === runtime) return prepareGameData(false);
    });
  });
  const disposeLocal = runtime.disposeLocalControllers;
  runtime.disposeLocalControllers = () => {
    questRecoveryPanel.hidden = true;
    questRecoveryRetry.onclick = questRecoveryDelete.onclick = null;
    inventoryRetry.onclick = null;
    rewardView.destroy();
    disposeLocal();
  };
  pendingDispose = runtime.disposeLocalControllers;
  const restoreQuest = async () => {
    const attempt = await boundary(readQuestRecovery);
    const recovery = attempt.ok ? attempt.value : attempt;
    if (activeRuntime !== runtime) return false;
    resumeCandidate = recovery.ok && recovery.value.kind === "resume_confirmation" ? recovery : null;
    showQuestRecovery(resumeCandidate ? null : recovery);
    if (!recovery.ok) {
      if (!["corrupt", "unsupported"].includes(recovery.kind))
        showError(recovery.error, "クエストの続きから再開できませんでした。", "QUEST_RESUME_FAILED");
      return false;
    }
    rewardView.show(recovery.value.kind === "reward" ? recovery.value.result : null);
    return recovery.value.kind !== "reward";
  };
  let questRecoveryBusy = false;
  const runQuestRecovery = async work => {
    if (questRecoveryBusy || activeRuntime !== runtime) return;
    questRecoveryBusy = true;
    questRecoveryRetry.disabled = questRecoveryDelete.disabled = true;
    try {
      await work();
    } catch (error) {
      if (activeRuntime === runtime) questRecoveryStatus.textContent = userError("QUEST_RECOVERY_FAILED",
        "クエストの再開データを確認できませんでした。", error);
    } finally {
      questRecoveryBusy = false;
      if (activeRuntime === runtime) questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
    }
  };
  questRecoveryRetry.onclick = () => runQuestRecovery(async () => {
    if (await restoreQuest()) await prepareGameData(false);
  });
  questRecoveryDelete.onclick = () => runQuestRecovery(async () => {
    const failed = runtime.questRecovery;
    if (!canDiscardQuestData(failed) || !window.confirm("クエストの再開データを削除しますか？")) return;
    const removed = await discardUnavailableCheckpoint(failed.checkpointDigest);
    if (activeRuntime !== runtime) return;
    if (!removed.ok) {
      questRecoveryStatus.textContent = userError("QUEST_RESUME_DELETE_FAILED",
        "クエストの保存データを削除できませんでした。", removed.error);
      return;
    }
    if (await restoreQuest()) await prepareGameData(false);
  });
  const sceneRetry = document.querySelector("#scene-retry");
  const sceneVersion = distribution.value.version;
  let sceneRequest = 0;
  sceneRetry.hidden = true;
  const prepareSceneDictionaries = () => sceneAssets.dictionaryGenerationId === null
    ? boundary(() => sceneAssets.prepareDictionaries()) : ok(null);
  view.activate = async (reference, activationId) => {
    const request = ++sceneRequest;
    sceneRetry.hidden = true;
    const available = await prepareSceneDictionaries();
    if (!available.ok) return available;
    if (activeRuntime !== runtime || request !== sceneRequest) return fail("Scene操作が更新されました。");
    const result = await runtime.activate(reference, {
      activationId, version: sceneVersion, generation: sceneAssets.dictionaryGenerationId,
    });
    const name = result.retryScene;
    if (activeRuntime === runtime && request === sceneRequest && name &&
        distribution.value.files.some(entry => entry.required_for === "scene" &&
          entry.path === "assets/scene/" + name + ".json")) {
      sceneRetry.hidden = false;
      sceneRetry.onclick = async () => {
        sceneRetry.disabled = true;
        try {
          const repaired = await distribution.value.repairScene(name, (bytes, scene) =>
            JSON.parse(wasm.validate_scene(new TextDecoder("utf-8", {fatal: true}).decode(bytes), scene)));
          if (activeRuntime !== runtime || request !== sceneRequest) return;
          if (!repaired.ok) {
            showError(repaired.error, "画面のデータを再取得できませんでした。", "SCENE_DOWNLOAD_FAILED");
            return;
          }
          const available = await prepareSceneDictionaries();
          if (activeRuntime !== runtime || request !== sceneRequest) return;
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
          if (activeRuntime === runtime && request === sceneRequest)
            showError(error, "画面の再読み込みを完了できませんでした。", "SCENE_RETRY_FAILED");
        } finally {
          sceneRetry.disabled = false;
        }
      };
    }
    return result;
  };
  const savedDeletion = await boundary(()=>deletion.status());
  if(!savedDeletion.ok)showError(savedDeletion.error, "データの削除状況を確認できませんでした。", "LOCAL_DELETION_STATUS_FAILED");
  if(savedDeletion.ok&&savedDeletion.value.control.pending){
    // Recovery must remain reachable even when a removed title asset cannot be prepared.
    runtime.server=new ServerRuntime(wasm,config);activeRuntime=runtime;
    deletionUI.setScene("title");document.querySelector("#startup").hidden=true;
    await deletionUI.open();pendingDispose=null;return ok(runtime);
  }
  const dictionaryAttempt = await boundary(() => prepareStartupDictionaries({
    sceneAssets, source, allowSchemaOnly, notifyDictionaryActivation, networkOnly,
  }));
  const prepared = dictionaryAttempt.ok ? dictionaryAttempt.value : dictionaryAttempt;
  if (!prepared.ok) return {...prepared,
    startupCode: "ASSET_DICTIONARY_UNAVAILABLE",
    startupMessage: sceneAssets.localAssetSource
      ? "画像や音声の情報を読み込めませんでした。配信元に必要な素材がそろっているか確認してください。"
      : "画像や音声の情報を読み込めませんでした。ゲームデータを再ダウンロードしてください。"};
  const fallback = await runtime.gameAssets.prepareCharacterFallback(
    distribution.value.files.find(entry => entry.path === CHARACTER_FALLBACK.slice(2)),
    {redownload: networkOnly},
  );
  if (!fallback.ok) return {...fallback,
    startupCode: "CHARACTER_FALLBACK_LOAD_FAILED",
    startupMessage: "キャラクター表示に必要な代替画像を読み込めませんでした。"};
  const indexed = await runtime.setIndex(sceneIndex);
  if (!indexed.ok) return {...indexed, code: "SCENE_INDEX_INVALID"};
  const entered = await runtime.transition("title", sceneVersion, sceneAssets.dictionaryGenerationId);
  if (!entered.ok) return {...entered,
    startupCode: "TITLE_DISPLAY_FAILED",
    startupMessage: "タイトル画面を表示できませんでした。画面に必要な画像や音声がそろっているか確認してください。"};
  runtime.server = new ServerRuntime(wasm, config);
  activeRuntime = runtime;
  itemBalances.hidden = false;
  drawControls.panel.hidden = false;
  pendingDispose=null;
  document.querySelector("#startup").hidden = true;
  // Quest-only acquisition must not hold the home Scene behind an unavailable distribution.
  void (async () => {
    const economy = await boundary(refreshOfflineEconomy);
    if (activeRuntime !== runtime) return;
    if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
    await restoreQuest();
    if (activeRuntime === runtime) await prepareGameData(false);
  })();
  return ok(runtime);

}

async function showOfflineItemBalances(runtime) {
  const status = document.querySelector("#offline-item-balance-status");
  const list = document.querySelector("#offline-item-balance-list");
  status.textContent = "残高を確認しています…";
  list.replaceChildren();
  const read = await boundary(() => offlineTransaction(state => ({
    answer: state === undefined ? fail("オフライン経済は未初期化です。") : runtime.gameAssets.itemBalances(state),
  })));
  if (activeRuntime !== runtime) return;
  const result = read.ok ? read.value : read;
  status.textContent = result.ok ? "" :
    userError("ITEM_BALANCE_READ_FAILED", "アイテムの所持数を読み込めませんでした。", result.error);
  if (!result.ok) return;
  list.replaceChildren(...result.value.map(({name, amount}) => {
    const item = document.createElement("li");
    item.textContent = `${name}：${amount}`;
    return item;
  }));
}

function installOfflineDrawControls(runtime, resultPanel, refreshEconomy, current) {
  const panel = document.querySelector("#offline-draw");
  const status = panel.querySelector("[role=status]");
  const buttons = [...panel.querySelectorAll("button")];
  let busy = false;
  let revision = 0;
  panel.hidden = true;
  panel.open = false;

  async function refresh() {
    const request = ++revision;
    for (const button of buttons) button.disabled = true;
    if (!current() || !panel.open || busy) return;
    const tables = new Map(["rare", "normal"].map(kind => [kind, runtime.gameAssets.gachaReady(kind, 0)]));
    const storage = [...tables.values()].some(table => table.ok)
      ? await boundary(checkOfflineDrawStorage)
      : fail("検証済みの抽選データがありません。");
    if (!current() || revision !== request) return;
    const unavailable = [...tables].filter(([, table]) => !table.ok);
    if (unavailable.length === tables.size) {
      status.textContent = userError("GACHA_DATA_UNAVAILABLE", "ガチャに必要なデータを読み込めませんでした。", unavailable);
    } else if (!storage.ok) {
      status.textContent = userError("GACHA_STORAGE_UNAVAILABLE",
        "ガチャの結果を保存できる状態か確認できませんでした。", storage.error);
    } else {
      status.textContent = unavailable.length
        ? userError("GACHA_DATA_UNAVAILABLE", "一部のガチャに必要なデータを読み込めませんでした。", unavailable)
        : "";
    }
    for (const button of buttons) button.disabled = !storage.ok || !tables.get(button.dataset.kind).ok;
  }

  panel.ontoggle = refresh;
  for (const button of buttons) button.onclick = async () => {
    if (!current() || busy || button.disabled) return;
    busy = true;
    let result;
    try {
      await refresh();
      result = await runtime.gameAssets.saveDraw(button.dataset.kind, 0, Number(button.dataset.draws));
      if (!current()) return;
      await refreshEconomy();
      if (!current()) return;
      if (result.ok) {
        showOfflineDraw(resultPanel, ok({latestDraw: result.value, inventory: ok(null), recoveredDraw: null}));
        resultPanel.open = true;
      }
    } finally {
      busy = false;
      await refresh();
      if (current() && result && !result.ok) {
        const messages = {
          GACHA_CURRENCY_INSUFFICIENT: "ガチャに必要なアイテムが足りません。",
          GACHA_INVENTORY_FULL: "キャラクターの所持枠に空きが足りません。",
          GACHA_QUEST_REWARD_PENDING: "先にクエストの報酬を確認してください。",
        };
        status.textContent = messages[result.code]
          ? userError(result.code, messages[result.code], result.error)
          : result.kind === "recovery_required"
            ? userError("GACHA_RECOVERY_REQUIRED", "ガチャの保存状況を確認する必要があります。", result.error)
            : gameDataError(result, "GACHA_DRAW_FAILED", "ガチャを実行できませんでした。");
      }
    }
  };
  return {panel, refresh};
}

function showOfflineDraw(panel, economy) {
  const receipt = economy.ok ? economy.value.latestDraw : null;
  const syncFailure = economy.ok && !economy.value.inventory.ok ? economy.value.inventory : null;
  const status = panel.querySelector("#offline-draw-status");
  const awardsList = panel.querySelector("#offline-draw-awards");
  panel.querySelector("#offline-inventory-retry").hidden = !syncFailure;
  panel.hidden = !receipt && !syncFailure;
  if (syncFailure) {
    status.textContent = userError("GACHA_INVENTORY_SYNC_FAILED",
      "ガチャの結果を所持データに反映できませんでした。", syncFailure.error);
    awardsList.replaceChildren();
    panel.open = true;
    return;
  }
  if (!receipt) return;
  const recovered = economy.value.recoveredDraw !== null;
  status.textContent = recovered
    ? `操作 ${receipt.gacha_operation_id} の確定結果を復元しました。`
    : `操作 ${receipt.gacha_operation_id}`;
  const awards = receipt.awarded.map(({character_id, owned_instance_id}) => {
    const item = document.createElement("li");
    item.textContent = `Character ID ${character_id}（所持個体 ${owned_instance_id}）`;
    return item;
  });
  awardsList.replaceChildren(...awards);
  if (recovered) panel.open = true;
}

async function importRecoveryFiles(selectFiles) {
  if (!recoveryAssets || importing || starting) return;
  importing = true;
  const buttons = [recoveryFiles, recoveryFilePicker, recoveryFolder, pendingList, retry, redownload, dictionaryUnverified];
  const previouslyDisabled = buttons.map(button => button.disabled);
  for (const button of buttons) button.disabled = true;
  try {
    const files = await selectFiles();
    if (files === null) return;
    importResult.hidden = false;
    if (files.length === 0) {
      importResult.textContent = "取り込み対象のファイルがありません。";
      return;
    }
    const expected = await deletionGeneration();
    const counts = new Map();
    for (const {name, size} of files) {
      if (size > 0) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const results = [];
    for (const file of files) {
      importResult.textContent = `素材取り込み ${results.length} / ${files.length}`;
      if (file.size > 0 && counts.get(file.name) > 1) {
        results.push(`${file.name}：${userError("ASSET_IMPORT_DUPLICATE_NAME",
          "同じ名前のファイルが複数あるため、取り込めませんでした。", file.name)}`);
        continue;
      }
      const options = {sceneAssets: recoveryAssets, file, deletionGeneration: expected};
      let selection = null;
      let result = await boundary(() => importSelectedAsset(options));
      if (result.ok && result.value.status === "selection_required") {
        const {generationId, hash, groups} = result.value;
        const group = await chooseImportGroup(file.name, groups);
        if (group !== null) {
          selection = {generationId, hash, group};
          result = await boundary(() => importSelectedAsset({...options, selection}));
        }
      }
      if (result.ok && ["unmatched", "selection_required"].includes(result.value.status)) {
        const {generationId, hash} = result.value;
        const assignment = await choosePendingAssignment(file.name);
        result = assignment === null ? ok({status: "skipped"}) : await boundary(() =>
          importSelectedAsset({...options, pending: {...assignment, generationId, hash}}));
      }
      if (result.ok && result.value.status === "overwrite_confirmation_required") {
        const {receipt} = result.value;
        const replaced = receipt.previous.filter(([, hash]) => hash !== null && hash !== receipt.hash);
        const approved = window.confirm(`${file.name} で次の素材を上書きしますか？\n${replaced.map(([path]) => path).join("\n")}`);
        result = approved
          ? await boundary(() => importSelectedAsset({...options, selection, confirmed: receipt}))
          : ok({status: "skipped"});
      }
      let description;
      if (!result.ok) {
        description = importFailure(result, "ASSET_IMPORT_FAILED", "素材を保存できませんでした。");
      } else if (result.value.status === "invalid") {
        const code = {unsupported_extension: "ASSET_IMPORT_FORMAT_UNSUPPORTED",
          empty_file: "ASSET_IMPORT_EMPTY_FILE"}[result.value.reason];
        description = importFailure({code, error: result.value.reason},
          "ASSET_IMPORT_FAILED", "素材を取り込めませんでした。");
      } else {
        description = {
        dictionary_matched: "保存しました。表示や再生はまだ確認できていません。",
        unmatched: "このファイルに対応する保存先が見つかりませんでした。",
        selection_required: "保存先を選んでください。",
        unmatched_saved: "保留に保存しました（描画・再生には使用しません）。",
        skipped: "保存を見送りました。",
      }[result.value.status] ?? userError("ASSET_IMPORT_RESULT_UNKNOWN",
        "素材の取り込み結果を確認できませんでした。", result.value.status);
      }
      results.push(`${file.name}: ${description}`);
    }
    importResult.textContent = [`素材取り込み ${files.length} / ${files.length}`, ...results].join("\n");
  } catch (error) {
    importResult.hidden = false;
    if (error?.supportCode === "ASSET_IMPORT_FOLDER_READ_FAILED") {
      importResult.textContent = userError(error.supportCode,
        "フォルダー内のファイルを確認できませんでした。フォルダーを選び直してください。", error);
    } else if (error?.name === "QuotaExceededError") {
      importResult.textContent = gameDataError({kind: "storage_full", error},
        "ASSET_IMPORT_FAILED", "素材を取り込めませんでした。");
    } else {
      importResult.textContent = userError("ASSET_IMPORT_FAILED", "素材を取り込めませんでした。", error);
    }
  } finally {
    buttons.forEach((button, index) => {button.disabled = previouslyDisabled[index];});
    recoveryFiles.value = "";
    importing = false;
  }
}

async function showPendingAssets() {
  if (!recoveryAssets || starting || importing) return;
  pendingList.disabled = true;
  const source = recoveryAssets;
  const output = document.querySelector("#recovery-pending-list-result");
  output.hidden = false;
  output.textContent = "保留素材を確認しています…";
  const result = await boundary(listPendingAssets);
  if (recoveryAssets !== source) return;
  pendingList.disabled = false;
  if (!result.ok) {
    output.textContent = userError("PENDING_ASSETS_READ_FAILED", "保留中の素材を読み込めませんでした。", result.error);
    return;
  }
  const rows = result.value.map(({id, name, category, targetId, status, issue}) => {
    const row = document.createElement("p");
    const target = targetId === null ? "" : ` / ${targetId}`;
    const state = issue || status === "invalid"
      ? userError("PENDING_ASSET_INVALID", "この素材を読み込めませんでした。", issue)
      : "保留中";
    row.textContent = `${name} — ${category}${target} — ${state}`;
    if (status !== "invalid") {
      const resolve = document.createElement("button");
      resolve.type = "button";
      resolve.textContent = "辞書で再照合";
      resolve.onclick = () => void resolveRecoveryPendingAsset(Number(id), name);
      row.append(" ", resolve);
    }
    return row;
  });
  output.replaceChildren(...rows);
  if (rows.length === 0) output.textContent = "保留素材はありません。";
}

async function resolveRecoveryPendingAsset(id, name) {
  if (!recoveryAssets || starting || importing) return;
  importing = true;
  let refresh = false;
  try {
    const options = {sceneAssets: recoveryAssets, id, deletionGeneration: await deletionGeneration()};
    let group = null;
    let result = await resolvePendingAsset(options);
    if (result.status === "selection_required") {
      group = await chooseImportGroup(name, result.groups);
      if (group === null) return;
      result = await resolvePendingAsset({...options, group});
    }
    importResult.hidden = false;
    if (result.status !== "matched_pending_confirmation") {
      importResult.textContent = `${name}：${userError("PENDING_ASSET_NO_DESTINATION",
        "この素材に対応する保存先が見つかりませんでした。", result.status)}`;
      return;
    }
    const destinations = result.receipt.previous.map(([path, hash]) =>
      hash !== null && hash !== result.receipt.hash ? `${path}（上書き）` : path);
    const confirmation = `${name} を次の保存先へ追加しますか？\n${destinations.join("\n")}`;
    if (!window.confirm(confirmation)) return;
    const saved = await resolvePendingAsset({...options, group, confirmed: result.receipt});
    if (saved.status !== "dictionary_matched") throw new Error("確認後に辞書の照合結果が変わりました。");
    importResult.textContent = `${name}：保存しました。表示や再生はまだ確認できていません。`;
    refresh = true;
  } catch (error) {
    importResult.hidden = false;
    importResult.textContent = userError("PENDING_ASSET_RESOLVE_FAILED", "保留中の素材を追加できませんでした。", error);
  } finally {
    importing = false;
    if (refresh) await showPendingAssets();
  }
}

async function choosePendingAssignment(name) {
  const dialog = document.querySelector("#recovery-import-pending");
  const category = document.querySelector("#recovery-pending-category");
  const target = document.querySelector("#recovery-pending-target");
  const label = document.querySelector("#recovery-pending-target-label");
  document.querySelector("#recovery-pending-file").textContent = name;
  category.value = "";
  target.value = "";
  const showTarget = () => {
    const character = category.value.includes("Character");
    label.hidden = target.disabled = !character;
    target.required = character;
  };
  category.onchange = showTarget;
  showTarget();
  dialog.returnValue = "";
  const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
  dialog.showModal();
  await closed;
  return dialog.returnValue === "save"
    ? {category: category.value, targetId: target.disabled ? null : target.valueAsNumber}
    : null;
}

async function chooseImportGroup(name, groups) {
  const dialog = document.querySelector("#recovery-import-candidates");
  const select = document.querySelector("#recovery-candidate-group");
  const paths = document.querySelector("#recovery-candidate-paths");
  document.querySelector("#recovery-candidate-file").textContent = name;
  const options = Object.entries(groups).map(([hash, destinations]) =>
    new Option(destinations.map(path => "./assets/" + path).join("、"), hash));
  select.replaceChildren(new Option("候補を選択してください", ""), ...options);
  const renderPaths = () => {
    paths.textContent = (groups[select.value] ?? []).map(path => "./assets/" + path).join("、");
  };
  select.onchange = renderPaths;
  renderPaths();
  dialog.returnValue = "";
  const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
  dialog.showModal();
  await closed;
  return dialog.returnValue === "apply" && Object.hasOwn(groups, select.value) ? select.value : null;
}

async function selectRecoveryFolder() {
  let directory;
  try {
    directory = await window.showDirectoryPicker({mode: "read"});
  } catch (error) {
    if (error.name === "AbortError") return null;
    throw error;
  }
  importResult.hidden = false;
  importResult.textContent = "件数集計中…";
  try {
    return await countImportDirectory(directory);
  } catch (error) {
    throw Object.assign(new Error("Could not enumerate files in the selected folder", {cause: error}),
      {supportCode: "ASSET_IMPORT_FOLDER_READ_FAILED"});
  }
}

async function prepareStartupDictionaries({
  sceneAssets, source, allowSchemaOnly, notifyDictionaryActivation, networkOnly,
}) {
  try {
    await sceneAssets.prepareDictionaries();
    return ok(null);
  } catch (error) {
    if (sceneAssets.localAssetSource) throw error;
    if (networkOnly && await repairActiveDictionaryGeneration()) {
      await sceneAssets.prepareDictionaries();
      return ok(null);
    }
    if (error.name !== "NotFoundError") throw error;
  }
  if (source === null) return {...fail("The dictionary release source is not configured"),
    code: "ASSET_DISTRIBUTION_UNCONFIGURED"};
  dictionaryUnverified.hidden = false;
  message.textContent = "素材辞書を取得して検証しています…";
  let options = {validationLevel: "schema_only"};
  if (!allowSchemaOnly) {
    const expected = await expectedDictionaryDigests(source);
    if (!expected.ok) return expected;
    options = {
      validationLevel: "digest_verified",
      digestListText: new TextDecoder("utf-8", {fatal:true}).decode(expected.value),
    };
  }
  const generation = await prepareDictionaryGeneration(options);
  const activated = await activateDictionaryGeneration(generation, {
    releaseId: source.release_id,
    releaseTag: source.release_tag,
    baseActiveRevision: null,
  });
  notifyDictionaryActivation(activated.generation_id);
  await sceneAssets.prepareDictionaries();
  dictionaryUnverified.hidden = true;
  return ok(null);
}

function installLocalControllers(runtime,view,audio,showError) {
  const startSettings = new QuestStartSettings(document.querySelector("#quest-start-settings"));
  startSettings.setScene(null);
  runtime.questPresentation = new QuestPresentation();
  runtime.questEvents = new EventTarget();
  runtime.questVoice = new QuestVoiceController(runtime.questPresentation,audio,view.assets,
    event=>runtime.questEvents.dispatchEvent(new CustomEvent(event.kind,{detail:event})),
    (detail,code)=>showError(detail,audioErrorMessages[code]??"クエストの音声を再生できませんでした。",code??"QUEST_VOICE_FAILED"));
  const lifecycle = new AbortController();
  let foregroundSerial=0;
  const foreground = async value => {
    const serial=++foregroundSerial;
    runtime.questPresentation.setForeground(value);
    if(!value)runtime.questVoice.setForeground(false);
    try{await audio.setForeground(value);}catch(error){showError(error,"音声を再生できませんでした。","AUDIO_PLAYBACK_FAILED");}
    if(serial===foregroundSerial)runtime.questVoice.setForeground(value);
  };
  document.addEventListener("visibilitychange", () => foreground(!document.hidden),{signal:lifecycle.signal});
  window.addEventListener("pagehide", () => foreground(false),{signal:lifecycle.signal});
  window.addEventListener("pageshow", () => foreground(!document.hidden),{signal:lifecycle.signal});
  const deletionChannel = new BroadcastChannel("reorsg-local-deletion");
  deletionChannel.onmessage = () => location.reload();
  const dictionaryChannel = new BroadcastChannel("reorsg-dictionary");
  dictionaryChannel.onmessage = ({data}) => {
    const generationId = data?.generation_id;
    if (view.assets.localAssetSource || !Number.isSafeInteger(generationId) || generationId < 1
        || generationId === view.assets.dictionaryGenerationId) return;
    runtime.questVoice.stop();
    view.assets.invalidateDictionaries();
  };
  const deletion = new LocalDeletion(()=>view.assets.deletionPaths(),()=>{
    runtime.questVoice.stop();view.assets.invalidateDictionaries();
    deletionChannel.postMessage({changed:true});
  },state=>{
    const balances=runtime.gameAssets.itemBalances(state);
    if(!balances.ok)throw new Error(balances.error);
    return balances.value;
  });
  const deletionUI = new LocalDeletionUI(deletion,{onOpen:()=>view.cancelPointer(),onComplete:()=>location.reload()});
  view.onCommit = name => {
    runtime.questVoice.stop();runtime.questPresentation.clear();deletionUI.setScene(name);
    startSettings.setScene(name);
  };
  let frame;
  const tick = now => {
    try {
      runtime.questVoice.tick(now);
    } catch (error) {
      showError(error, "クエストの演出を続けられませんでした。", "QUEST_PRESENTATION_FAILED");
      return;
    }
    frame=requestAnimationFrame(tick);
  };
  frame=requestAnimationFrame(tick);
  runtime.disposeLocalControllers = () => {
    cancelAnimationFrame(frame);lifecycle.abort();deletionChannel.close();dictionaryChannel.close();deletionUI.destroy();runtime.questVoice.destroy();
    startSettings.setScene(null);
  };
  runtime.questPresentation.setForeground(!document.hidden);
  runtime.questVoice.setForeground(!document.hidden);
  return {
    deletion, deletionUI,
    notifyDictionaryActivation: generationId => dictionaryChannel.postMessage({generation_id: generationId}),
  };
}

retry.addEventListener("click", () => initialize(false));
recoveryFilePicker.addEventListener("click", () => recoveryFiles.click());
recoveryFiles.addEventListener("change", () => void importRecoveryFiles(() => [...recoveryFiles.files]));
recoveryFolder.addEventListener("click", () => void importRecoveryFiles(selectRecoveryFolder));
pendingList.addEventListener("click", () => void showPendingAssets());
redownload.addEventListener("click", () => initialize(true));
dictionaryUnverified.addEventListener("click", () => {
  if (window.confirm("配布元の SHA-256 と照合しません。辞書の形式と保存先を検証して取得を続けますか？")) {
    void initialize(false, true);
  }
});
document.querySelector("#reload").addEventListener("click", () => location.reload());
initialize();
