import {ServerRuntime} from "./api/server-runtime.js";
import {AudioSystem} from "./audio/audio-system.js";
import {SceneRuntime} from "./scene/scene-runtime.js";
import {SceneView} from "./scene/scene-view.js";
import {SceneAssets} from "./scene/scene-assets.js";
import {WebGLRenderer} from "./graphics/webgl-renderer.js";
import {validateStaticSources} from "./data/data-validation.js";
import {assetPolicy, boundary, fail, ok} from "./shared/io.js";
import {storageError, userError} from "./shared/user-error.js";
import {prepareDistribution} from "./data/distribution.js";
import {GameAssets} from "./data/game-assets.js";
import {audioErrorMessages, gameDataError, sceneDataMessages, showMasterDiagnostics} from "./data/game-data-diagnostics.js";
import {prepareStartupGameData} from "./data/startup-game-data.js";
import {checkAndActivateGameDataRevision} from "./data/game-data-revision.js";
import {createGameDataStatus} from "./data/game-data-status.js";
import {createGameDataPreparation} from "./data/game-data-preparation.js";
import {prepareStartupDictionaries} from "./data/startup-dictionaries.js";
import {assetPreferences, listPendingAssets, recoverAssetOperations, resolvePendingAsset, saveAssetPreference,
  withAssetImportJob} from "./data/asset-operation-recovery.js";
import {countImportDirectory, selectedFiles} from "./data/asset-import-directory.js";
import {createAssetImportDialogs} from "./data/asset-import-dialogs.js";
import {chooseConflictingSources, planImportCandidates, stopImportAfter} from "./data/asset-import-plan.js";
import {excludedReasons, importOutcomes, importSummary, renderImportPage} from "./data/asset-import-results.js";
import {importCharacterNames} from "./data/character-name-import.js";
import {createAssetReader} from "./data/asset-import-worker-client.js";
import {generation as deletionGeneration, offlineTransaction} from "./data/offline-store.js";
import {installOfflineEconomyUI} from "./data/offline-economy-ui.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {QuestPartyView} from "./quest/quest-party-view.js";
import {discardUnavailableCheckpoint} from "./quest/quest-storage.js";
import {createQuestRecovery} from "./quest/quest-recovery.js";
import {importDirectFiles, placeReadyImports, resumeImportFiles, stageImportFiles} from "./data/asset-import-controller.js";
import {listWaitingImportJobs, readReadyPlacement} from "./data/asset-import-records.js";
import {streamZipEntry} from "./data/asset-import-zip.js";
import {installAssetRepairControls} from "./data/asset-repair-ui.js";
import {QuestRewardView} from "./quest/quest-reward-view.js";
import {installQuestResults} from "./quest/quest-results.js";
import {QuestDefeatView} from "./quest/quest-defeat-view.js";
import {QuestSelectionView} from "./quest/quest-selection-view.js";
import {installOfflineQuestEntry} from "./quest/offline-quest-entry.js";
import {installQuestBattleScene} from "./quest/quest-battle-scene.js";
import {installLocalControllers} from "./quest/local-controllers.js";
import {installOfflineSceneActions} from "./quest/offline-scene-actions.js";
import {rustCore, setRustCore} from "./shared/rust-core.js";

const message = document.querySelector("#message");
const startupProgress = document.querySelector("#startup-progress");
const startupLoadingImage = document.querySelector("#startup-loading-image");
const startupProgressCount = document.querySelector("#startup-progress-count");
const startupProgressBytes = document.querySelector("#startup-progress-bytes");
const startupErrorContext = document.querySelector("#startup-error-context");
const startupDownloadCancel = document.querySelector("#startup-download-cancel");
const retry = document.querySelector("#retry");
const recovery = document.querySelector("#recovery");
const assetRecoveryHelp = document.querySelector("#asset-recovery-help");
const assetRecoveryControls = document.querySelector("#asset-recovery-controls");
const recoveryDescription = document.querySelector("#recovery-description");
const recoveryRetryActions = document.querySelector("#recovery-retry-actions");
const repairFileInput = document.querySelector("#recovery-repair-file");
const repairFilePicker = document.querySelector("#recovery-repair-select");
const repairFolderInput = document.querySelector("#recovery-repair-directory");
const repairZipInput = document.querySelector("#recovery-repair-archive");
const repairFolderPicker = document.querySelector("#recovery-repair-folder");
const repairZipPicker = document.querySelector("#recovery-repair-zip");
const repairPickers = [repairFilePicker, repairFolderPicker, repairZipPicker];
const writerStopMessage = "以前の素材書込みの終了を確認できません。ほかのタブやホーム画面から開いたアプリを閉じて、復旧を再試行してください。続く場合はブラウザーを終了し、開き直してから再試行してください。";
const assetImportBack = document.querySelector("#asset-import-back");
const characterNameImport = document.querySelector("#character-name-import");
characterNameImport.addEventListener("change", async () => {
  const file = characterNameImport.files?.[0];
  if (!file) return;
  const status = document.querySelector("#character-name-import-status");
  characterNameImport.disabled = true;
  status.textContent = "";
  const imported = await boundary(() => importCharacterNames(file,
    name => window.confirm(`${name} を置き換えますか？`)));
  const result = imported.ok ? imported.value : imported;
  status.textContent = result.ok
    ? result.cancelled ? "取り込みを中止しました。" : "名称データを保存しました。"
    : result.error;
  characterNameImport.value = "";
  characterNameImport.disabled = false;
});
const assetAddTitle = document.querySelector("#asset-add-title");
const assetSettings = document.querySelector("#asset-settings");
const allowAssetOverwrite = document.querySelector("#allow-asset-overwrite");
const assetSettingsStatus = document.querySelector("#asset-settings-status");
const redownload = document.querySelector("#redownload");
const dictionaryUnverified = document.querySelector("#dictionary-unverified");
const recoveryFiles = document.querySelector("#recovery-asset-files");
const recoveryFilePicker = document.querySelector("#recovery-asset-file-picker");
const recoveryFolder = document.querySelector("#recovery-asset-folder");
const recoveryFolderInput = document.querySelector("#recovery-asset-directory");
const recoveryZip = document.querySelector("#recovery-asset-zip");
const recoveryZipInput = document.querySelector("#recovery-asset-archive");
const importProgress = document.querySelector("#recovery-import-progress");
const importCancel = document.querySelector("#recovery-import-cancel");
const importSource = document.querySelector("#recovery-import-source");
const importStartActions = document.querySelector("#recovery-import-start-actions");
const importMove = document.querySelector("#recovery-import-move");
const importDetails = document.querySelector("#recovery-import-details");
const overwritePolicy = document.querySelector("#recovery-import-overwrite-policy");
const overwriteReset = document.querySelector("#recovery-import-overwrite-reset");
const pendingList = document.querySelector("#recovery-pending-list");
const importResult = document.querySelector("#recovery-import-result");
const {importDialog, choosePendingAssignment, chooseImportGroup, chooseImportOverwrite,
  chooseInputConflict, updateOverwritePolicy} = createAssetImportDialogs({
  importResult, overwritePolicy, overwriteReset, cancelAssetImport,
});
let starting = false;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;
let pendingDispose = null;
let recoveryAssets = null;
let repairAssets = null;
let importing = false;
let startupDownload = null;
let startupPhase = "";
let importChoice = null;
let importJob = null;
let importEntries = [];
let importPage = 0;

export function currentRuntime() { return activeRuntime; }

const questPartyMessages = {
  QUEST_PARTY_NOT_CONFIGURED: "クエストの編成を保存してから開始してください。",
  QUEST_PARTY_SCHEMA_UNSUPPORTED: "保存したクエストの編成は、このバージョンでは使えない形式です。",
  QUEST_PARTY_MASTER_UNAVAILABLE: "保存した編成を確認するためのゲームデータがそろっていません。",
  QUEST_PARTY_INVALID: "保存したクエストの編成の内容を確認できませんでした。",
};

const importErrorMessages = {
  ASSET_IMPORT_EMPTY_FILE: "空のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_UNSUPPORTED: "この種類のファイルは取り込めません。",
  ASSET_IMPORT_FORMAT_CHECK_FAILED: "ファイルの内容を確認できませんでした。素材ファイルを確認してください。",
  ASSET_IMPORT_SELECTION_CHANGED: "選んだ素材や保存先の情報が変更されました。ファイルを選び直してください。",
  ASSET_IMPORT_ZIP_INVALID: "このZIPの内容を確認できませんでした。",
  ASSET_IMPORT_DICTIONARY_CHANGED: "素材辞書が変更されたため、取り込みを停止しました。",
  ASSET_IMPORT_MOVE_PERMISSION_REQUIRED: "元ファイルを削除する許可がありません。コピーを選んでください。",
  ASSET_IMPORT_SOURCE_UNAVAILABLE: "取り込み元を読み込めなくなったため、取り込みを停止しました。",
  ASSET_IMPORT_ZIP_ENTRY_INVALID: "ZIP 内のこのファイルを展開できませんでした。",
  ASSET_IMPORT_WORKER_STOPPED: "素材を確認する処理が停止しました。取り込みをやり直してください。",
  ASSET_IMPORT_RECOVERY_REQUIRED: "復旧が必要です。ページを再読み込みして素材の状態を確認してください。",
};

function importFailure(failure, fallbackCode, fallbackMessage) {
  if (failure.reason === "writer_stop_unconfirmed")
    return userError(failure.reason, writerStopMessage);
  if (Object.hasOwn(importErrorMessages, failure.code))
    return userError(failure.code, importErrorMessages[failure.code], failure.error);
  return gameDataError(failure, fallbackCode, fallbackMessage);
}

async function initialize(networkOnly = false, allowSchemaOnly = false) {
  if (starting || importing) return;
  starting = true;
  retry.textContent = "タイトルを再試行";
  redownload.hidden = false;
  redownload.textContent = "配布データを再ダウンロード";
  document.querySelector("#startup-distribution-status").hidden = true;
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), null);
  const controller = new AbortController();
  startupDownload = controller;
  startupDownloadCancel.hidden = true;
  startupDownloadCancel.disabled = false;
  startupProgressBytes.hidden = startupErrorContext.hidden = true;
  startupPhase = "端末準備";
  recoveryAssets = null;
  repairAssets = null;
  for (const picker of repairPickers) picker.hidden = true;
  recoveryFiles.disabled = true;
  recoveryFilePicker.disabled = true;
  recoveryZip.disabled = recoveryZipInput.disabled = recoveryFolderInput.disabled = true;
  recoveryFolder.disabled = true;
  pendingList.disabled = true;
  document.querySelector("#startup").hidden = false;
  if (startupLoadingImage) startupLoadingImage.hidden = false;
  recovery.hidden = true;
  assetRecoveryHelp.hidden = true;
  assetRecoveryControls.hidden = true;
  stageAssetSelection(null);
  dictionaryUnverified.hidden = true;
  message.textContent = "起動用データを確認しています…";
  const result = await boundary(() => start(networkOnly, allowSchemaOnly, controller.signal));
  startupDownload = null;
  startupDownloadCancel.hidden = true;
  if (startupLoadingImage) startupLoadingImage.hidden = true;
  if (startupProgress) startupProgress.hidden = true;
  if (startupProgressCount) startupProgressCount.hidden = true;
  startupProgressBytes.hidden = true;
  const outcome = result.ok ? result.value : result;
  const distributionStatus = document.querySelector("#startup-distribution-status");
  distributionStatus.hidden = !outcome.publication;
  if (outcome.publication) {
    const {stored, total} = outcome.publication;
    distributionStatus.textContent = "配布ファイルの保存 " + stored + "/" + total + " 件" +
      (stored < total ? "。一部の機能はデータを取得するまで利用できません。" : "。");
  }
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), outcome);
  if (!outcome.ok) {
    activeRuntime?.server?.destroy();
    const dispose=pendingDispose??activeRuntime?.disposeLocalControllers;
    dispose?.();pendingDispose=null;activeRuntime=null;
    activeView?.destroy();activeView=null;
    activeAudio?.destroy();activeAudio=null;
    document.querySelector("#loading").hidden=true;
    if (outcome.setup) retry.textContent = "タイトルへ進む";
    if (outcome.setup && outcome.publication && outcome.publication.stored < outcome.publication.total)
      retry.textContent = "準備済みの機能を利用";
    recoveryDescription.textContent = outcome.setup
      ? "ゲームに必要な画像や音声を追加し、準備ができたらタイトルへ進んでください。"
      : "タイトルを準備できませんでした。";
    message.textContent = outcome.setup && !outcome.error
      ? "初回の準備"
      : controller.signal.aborted
      ? "ダウンロードを中止しました。再試行すると保存済みのファイルを確認して再開します。"
      : gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
        outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
    startupErrorContext.hidden = controller.signal.aborted || typeof outcome.path !== "string";
    if (!startupErrorContext.hidden)
      startupErrorContext.querySelector("p").textContent = `処理：${startupPhase}\n対象：${outcome.path}`;
    redownload.disabled=!window.isSecureContext||!navigator.storage?.getDirectory;
    if (outcome.kind === "invalid_published_data") redownload.textContent = "修正版を確認";
    if (outcome.reason === "writer_stop_unconfirmed") {
      retry.textContent = "復旧を再試行";
      redownload.hidden = true;
    }
    if (repairAssets) {
      retry.textContent = "復旧を再試行";
      redownload.hidden = true;
      repairFilePicker.hidden = false;
      repairFolderPicker.hidden = typeof window.showDirectoryPicker !== "function" && !("webkitdirectory" in repairFolderInput);
      repairZipPicker.hidden = false;
      message.textContent = userError("ASSET_IMPORT_RECOVERY_REQUIRED", outcome.error);
    }
    showAssetImport(false);
  }
  starting = false;
}

function showAssetImport(fromTitle) {
  const canImport = recoveryAssets !== null;
  assetRecoveryControls.hidden = assetRecoveryHelp.hidden = !canImport;
  recoveryFiles.disabled = recoveryFilePicker.disabled = pendingList.disabled = !canImport;
  recoveryZip.disabled = recoveryZipInput.disabled = !canImport;
  const canSelectFolder = typeof window.showDirectoryPicker === "function" || "webkitdirectory" in recoveryFolderInput;
  recoveryFolder.hidden = !canImport;
  recoveryFolder.disabled = recoveryFolderInput.disabled = !canImport || !canSelectFolder;
  document.querySelector("#recovery-folder-unavailable").hidden = !canImport || canSelectFolder;
  recoveryDescription.hidden = recoveryRetryActions.hidden = fromTitle;
  assetImportBack.hidden = !fromTitle;
  recovery.hidden = false;
}

function startupTask(signal, task, completed, total, bytes) {
  if (signal.aborted) return;
  const sameTask = startupPhase === task;
  startupPhase = task;
  message.textContent = task;
  startupProgress.hidden = false;
  startupProgressCount.hidden = total === null;
  if (bytes) {
    const format = new Intl.NumberFormat("ja-JP");
    startupProgressBytes.hidden = false;
    startupProgressBytes.textContent = `受信済み ${format.format(bytes.received)} バイト` +
      (Number.isSafeInteger(bytes.total) ? ` ／ 対象 ${format.format(bytes.total)} バイト` : "");
  } else if (!sameTask) {
    startupProgressBytes.hidden = true;
  }
  if (total === null) startupProgress.removeAttribute("value");
  else {
    startupProgress.max = total;
    startupProgress.value = completed;
    startupProgressCount.textContent = `${completed} / ${total}`;
  }
}

let validateDistributionSources;

async function start(networkOnly, allowSchemaOnly, signal) {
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
  validateDistributionSources ??= (files, unavailable, scenePaths) =>
    validateStaticSources(wasm, files, unavailable, scenePaths);
  setRustCore(wasm);
  const localAssets = new SceneAssets();
  const localRecovery = await boundary(() => recoverAssetOperations(localAssets));
  if (["committed_missing", "committed_hash_mismatch"].includes(localRecovery.reason)) repairAssets = localAssets;
  if (localRecovery.reason === "writer_stop_unconfirmed") return {...localRecovery,
    startupCode: localRecovery.reason, startupMessage: writerStopMessage};
  if (repairAssets) return {...localRecovery, startupCode: localRecovery.code,
    startupMessage: "保存した素材を修復する必要があります。"};
  if (!localRecovery.ok) return {...localRecovery,
    startupCode: "LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage: "ブラウザーに保存した素材の状態を確認できませんでした。ページを再読み込みしてください。"};
  recoveryAssets = localAssets;
  let firstConnection = false;
  const distribution = await prepareDistribution({networkOnly,
    signal,
    clientBuildId: document.querySelector('meta[name="client-build-id"]')?.content || null,
    validateCandidate: validateDistributionSources,
    onInitial() { firstConnection = true; startupDownloadCancel.hidden = false; },
    onProgress: (task, completed, total, bytes) => startupTask(signal, task, completed, total, bytes),
  });
  if (!distribution.ok) return distribution;
  const {runtimeConfig: config, sceneIndex, gameAssetsSource: source} = distribution.value;
  const savedDeletion = await boundary(() => offlineTransaction((_state, control) => ({answer: {control}})));
  if (!savedDeletion.ok || !savedDeletion.value.control.pending) {
    const sceneAssets = recoveryAssets;
    const dictionaryAttempt = await boundary(() => prepareStartupDictionaries({
      sceneAssets, source, metadata: distribution.value.gameAssetsMetadata,
      allowSchemaOnly, networkOnly, signal,
      onCancelable: () => { startupDownloadCancel.hidden = false; },
      onDownload: () => {
        dictionaryUnverified.hidden = false;
        message.textContent = "素材辞書を取得して検証しています…";
      },
      onProgress: (task, completed, total) => startupTask(signal, task, completed, total),
      onReady: () => { dictionaryUnverified.hidden = true; },
    }));
    const prepared = dictionaryAttempt.ok ? dictionaryAttempt.value : dictionaryAttempt;
    if (!prepared.ok) return {...prepared,
      startupCode: "ASSET_DICTIONARY_UNAVAILABLE",
      startupMessage: "素材辞書を準備できませんでした。配布データを再ダウンロードしてください。"};
  }
  signal.throwIfAborted();
  if (config.entry_scene !== "title")
    return {...fail("The startup scene is not title"),
      startupCode: "STARTUP_SCENE_INVALID",
      startupMessage: "起動用の画面設定に問題があります。ゲームデータを再ダウンロードしてください。"};
  const gameAssets = new GameAssets(wasm, source, distribution.value.version,
    () => activeRuntime?.server?.session.state.player_id ?? null, distribution.value.gameAssetsMetadata);
  const pendingDeletion = savedDeletion.ok && savedDeletion.value.control.pending;
  const preparedGameData = await prepareStartupGameData({
    gameAssets, files: distribution.value.files, readScene: name => distribution.value.readScene(name),
    wasm, recoveryAssets, hasSource: source !== null, networkOnly, pendingDeletion, firstConnection,
    signal, startupDownloadCancel,
    onProgress: (task, completed, total, bytes) => startupTask(signal, task, completed, total, bytes),
  });
  if (!preparedGameData.ok) return preparedGameData;
  const initiallyPrepared = preparedGameData.value;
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
  const sceneAssets = new SceneAssets({audioDecoder:(data,assets)=>audio.prepare(data,assets)});
  const view = new SceneView(renderer, sceneAssets, {
    audio,
    setLoading: value => { document.querySelector("#loading").hidden = !value; },
    onError: showSceneError,
    isCurrent: ticket => ticket.version === distribution.value.version
      && ticket.generation === sceneAssets.dictionaryGenerationId,
  });
  activeView = view;
  const runtime = new SceneRuntime(wasm, view, distribution.value.readScene);
  const questSceneTransition = Symbol();
  view.canTransition = (name, authorization) => runtime.questBattle && !runtime.questBattle.completed
    && !(authorization === questSceneTransition && ["battle_quest", "result_quest"].includes(name))
    ? fail("クエストの戦闘中は画面を切り替えられません。") : ok(null);
  const {deletionUI}=installLocalControllers(runtime, view, audio, showError, {assetAddTitle, assetSettings});
  pendingDispose=runtime.disposeLocalControllers;
  runtime.gameAssets = gameAssets;
  runtime.questParty = new QuestPartyStorage(text => runtime.gameAssets.validateQuestParty(text));
  const dataRetry = document.querySelector("#game-data-retry");
  const isCurrentRuntime = () => activeRuntime === runtime;
  const dataStatus = createGameDataStatus({
    dataRetry, current: isCurrentRuntime, source,
    checkGameDataRevision: () => checkGameDataRevision(), redownload: () => prepareGameData(true),
  });
  const economyUI = installOfflineEconomyUI(runtime, {
    current: isCurrentRuntime, checkRevision: () => checkGameDataRevision(), showError,
  });
  const {refreshOfflineEconomy} = economyUI;
  let homeVisit = null;
  let prepareQuestBattle = null;
  let questRecoveryBusy = false;
  const questRecoveryPanel = document.querySelector("#offline-quest-recovery");
  const questRecoveryTitle = document.querySelector("#offline-quest-recovery-title");
  const questRecoveryStatus = document.querySelector("#offline-quest-recovery-status");
  const questRecoveryRetry = document.querySelector("#offline-quest-recovery-retry");
  const questRecoveryDelete = document.querySelector("#offline-quest-recovery-delete");
  const questResume = document.querySelector("#offline-quest-resume");
  questRecoveryPanel.hidden = true;
  questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
  const canDiscardQuestData = result =>
    ["corrupt", "unsupported", "resume_verified", "defeat_verified"].includes(result?.kind) && typeof result.checkpointDigest === "string";
  const showQuestRecovery = result => {
    runtime.questRecovery = result;
    const interruptedWrite = result?.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED";
    const pendingCleanup = result?.kind === "checkpoint_cleanup_pending";
    const pendingRewardScene = result?.kind === "reward_scene_pending";
    const defeated = result?.kind === "defeat_verified";
    const canEnter = defeated || result?.kind === "resume_verified";
    questRecoveryPanel.hidden = !interruptedWrite && !pendingCleanup && !pendingRewardScene &&
      !canEnter && !["corrupt", "unsupported", "missing", "invalid_published_data"].includes(result?.kind);
    questRecoveryTitle.textContent = pendingRewardScene ? "クエスト報酬" : pendingCleanup ? "受取済み報酬の後処理"
      : interruptedWrite ? "Quest の保存を復旧"
      : defeated ? "クエスト失敗"
      : canEnter ? "Quest の保存データ" : "Quest の再開データを利用できません";
    questRecoveryRetry.hidden = canEnter;
    questRecoveryRetry.textContent = interruptedWrite ? "復旧を再試行"
      : result?.kind === "invalid_published_data" ? "修正版を確認"
        : result?.kind === "missing" ? "ゲームデータを再ダウンロード" : "再試行";
    questResume.hidden = !canEnter;
    questResume.textContent = defeated ? "再挑戦" : "再開";
    questResume.disabled = prepareQuestBattle === null || questRecoveryBusy;
    questRecoveryDelete.textContent = defeated ? "再挑戦しない" : canEnter ? "再開しない" : "保存データを削除";
    questRecoveryStatus.textContent = "";
    if (!questRecoveryPanel.hidden) {
      if (pendingCleanup) {
        questRecoveryStatus.textContent = userError(result.code,
          "報酬は受取・確認済みです。残っている再開データの整理を再試行してください。", result.error);
      } else if (interruptedWrite) {
        questRecoveryStatus.textContent = userError(result.code,
          "クエストの保存処理が中断されました。保存済みデータを保持しています。", result.error);
      } else if (canEnter) {
        questRecoveryStatus.textContent = "Wave " + result.waveIndex + " の保存データを確認しました。";
        if (!prepareQuestBattle) questRecoveryStatus.textContent += " この配布にはクエスト戦闘画面の設定がありません。";
      } else if (result.kind === "missing") {
        questRecoveryStatus.textContent = userError("QUEST_RESUME_DATA_MISSING",
          "クエストの再開に必要なゲームデータが不足しているか、確認できませんでした。", result);
      } else if (result.kind === "invalid_published_data") {
        questRecoveryStatus.textContent = [result.error, result.diagnostic].filter(Boolean).join("\n");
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
  const checkGameDataRevision = () => checkAndActivateGameDataRevision({
    gameDataIdentity: distribution.value.gameDataIdentity, gameAssets: runtime.gameAssets,
    current: isCurrentRuntime, chooseImportGroup, validateDistributionSources, wasm, sceneAssets,
  });
  const questSelection = new QuestSelectionView(document.querySelector("#offline-quest-selection"),
    id => runtime.startOfflineQuest(id),
    () => runtime.transition("home", distribution.value.version, sceneAssets.dictionaryGenerationId), checkGameDataRevision,
    () => dataRetry.disabled ? fail("ゲームデータを確認中です。") : prepareGameData(true));
  const partyView = new QuestPartyView(document.querySelector("#offline-quest-party"),
    runtime.questParty, () => runtime.gameAssets.questPartyCharacterAbilities(),
    saved => { runtime.questPartyState = saved; });
  document.querySelector("#offline-quest-edit-party").onclick = () => partyView.open();
  runtime.registerQuestBattleEntry = prepare => {
    if (typeof prepare !== "function") return fail("クエストの戦闘画面を準備できません。");
    prepareQuestBattle = prepare;
    questSelection.refresh(runtime.gameAssets.questEntries, true);
    if (homeVisit) showQuestRecovery(runtime.questRecovery);
    return ok(null);
  };
  installQuestBattleScene(runtime, {
    sceneIndex,
    enterScene: (name, authorization, stage) =>
      runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, authorization, stage),
    currentScene: () => activeRuntime === runtime ? runtime.active : null,
  });
  const enterQuest = installOfflineQuestEntry(runtime, {
    partyView,
    current: isCurrentRuntime,
    getHomeVisit: () => homeVisit,
    getGeneration: () => sceneAssets.dictionaryGenerationId,
    checkReady: (name, generation) => runtime.checkReady(name, sceneVersion, generation),
    getBattleEntry: () => prepareQuestBattle,
    questPartyMessages, sceneErrors, showError,
  });
  installOfflineSceneActions(runtime, {
    current: isCurrentRuntime,
    enterQuestScene: name => enterQuestScene(name),
    checkReady: name => runtime.checkReady(name, sceneVersion, sceneAssets.dictionaryGenerationId),
    openTitleAssetImport, partyView, questSelection,
    receiveRewards: () => rewardView.receive(),
    closeResult: continueTransition => rewardView.visible
      ? rewardView.close(continueTransition) : defeatView.close(continueTransition),
    retryQuest: continueTransition => defeatView.chooseRetry(continueTransition),
  });
  const {restoreQuest, verifyQuestResume, clearCandidate} = createQuestRecovery(runtime, {
    current: isCurrentRuntime, getHomeVisit: () => homeVisit, showQuestRecovery, showError, questRecoveryStatus,
  });
  const prepareGameData = createGameDataPreparation(runtime, {
    dataRetry, dataStatus, current: isCurrentRuntime, verifyQuestResume,
    refreshQuestSelection: () => questSelection.refresh(runtime.gameAssets.questEntries, typeof prepareQuestBattle === "function"),
    refreshRewardItems: () => rewardView.refreshItems(),
    refreshOfflineEconomy, refreshDrawControls: economyUI.refreshDrawControls, questPartyMessages, showError,
  });
  const rewardView = new QuestRewardView(document.querySelector("#offline-quest-reward"),
    id => runtime.gameAssets.offlineItemLabel(id), async () => {
      if (!homeVisit)
        return runtime.transition("home", sceneVersion, sceneAssets.dictionaryGenerationId);
      const restored = await restoreQuest();
      if (restored && activeRuntime === runtime) await prepareGameData(false);
      return ok(null);
    });
  const defeatView = new QuestDefeatView(document.querySelector("#offline-quest-defeat"), () =>
    runtime.transition("home", sceneVersion, sceneAssets.dictionaryGenerationId));
  const enterQuestScene = (name, stage) => runtime.active?.scene === name ? ok(null)
    : runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, questSceneTransition, stage);
  const isEnteringDefeatRetry = installQuestResults(runtime, {
    enterQuestScene, questSceneTransition, defeatView, rewardView,
  });
  const disposeLocal = runtime.disposeLocalControllers;
  runtime.disposeLocalControllers = () => {
    questRecoveryPanel.hidden = true;
    questRecoveryRetry.onclick = questRecoveryDelete.onclick = questResume.onclick = null;
    economyUI.dispose();
    rewardView.destroy();
    defeatView.destroy();
    partyView.close();
    questSelection.close();
    disposeLocal();
  };
  pendingDispose = runtime.disposeLocalControllers;
  const commitLocalScene = view.onCommit;
  view.onCommit = name => {
    commitLocalScene(name);
    partyView.close();
    questSelection.close();
    homeVisit = name === "home" ? Symbol() : null;
    if (name === "quest_select")
      questSelection.show(runtime.gameAssets.questEntries, typeof prepareQuestBattle === "function");
    clearCandidate();
    showQuestRecovery(null);
    rewardView.show(null);
    if (isEnteringDefeatRetry()) defeatView.panel.hidden = true;
    else defeatView.show(null);
    if (homeVisit) void restoreQuest().then(restored => {
      if (restored) return verifyQuestResume();
    });
  };
  const runQuestRecovery = async work => {
    if (questRecoveryBusy || !homeVisit || activeRuntime !== runtime) return;
    const visit = homeVisit;
    questRecoveryBusy = true;
    questRecoveryRetry.disabled = questRecoveryDelete.disabled = questResume.disabled = true;
    try {
      await work();
    } catch (error) {
      if (activeRuntime === runtime && homeVisit === visit) questRecoveryStatus.textContent = userError("QUEST_RECOVERY_FAILED",
        "クエストの再開データを確認できませんでした。", error);
    } finally {
      questRecoveryBusy = false;
      if (activeRuntime === runtime) {
        questRecoveryRetry.disabled = questRecoveryDelete.disabled = false;
        questResume.disabled = prepareQuestBattle === null;
      }
    }
  };
  questRecoveryRetry.onclick = () => runQuestRecovery(async () => {
    const recovery = runtime.questRecovery;
    if (recovery?.kind === "reward_scene_pending") {
      await restoreQuest();
      return;
    }
    if (recovery?.kind === "invalid_published_data") {
      const revision = await checkGameDataRevision();
      if (activeRuntime !== runtime || runtime.questRecovery !== recovery) return;
      showQuestRecovery(recovery);
      if (revision.userMessage) questRecoveryStatus.textContent += "\n" + revision.userMessage;
      return;
    }
    if (await restoreQuest()) await prepareGameData(recovery?.kind === "missing");
  });
  questResume.onclick = () => runQuestRecovery(async () => {
    const visit = homeVisit;
    const candidate = runtime.questRecovery;
    if (!["resume_verified", "defeat_verified"].includes(candidate?.kind) || !prepareQuestBattle) return;
    const resumed = await enterQuest(() => candidate.kind === "defeat_verified"
      ? runtime.gameAssets.retrySavedQuest(candidate.checkpointDigest)
      : runtime.gameAssets.resumeQuestWave(candidate.checkpointDigest), visit);
    if (!resumed.ok && activeRuntime === runtime && (resumed.sceneRestored || resumed.sceneRecoveryError)) {
      showError(resumed.sceneRecoveryError || resumed.questCleanupError
        ? {start:resumed.error, restore:resumed.sceneRecoveryError, cleanup:resumed.questCleanupError} : resumed.error,
        "クエストの続きを開始できませんでした。", "QUEST_RESUME_FAILED");
    } else if (!resumed.ok && activeRuntime === runtime && homeVisit === visit) {
      questRecoveryStatus.textContent = userError("QUEST_RESUME_FAILED",
        "クエストの続きを開始できませんでした。", resumed.error);
    }
  });
  questRecoveryDelete.onclick = () => runQuestRecovery(async () => {
    const visit = homeVisit;
    const failed = runtime.questRecovery;
    if (!canDiscardQuestData(failed) || !window.confirm("クエストの再開データを削除しますか？")) return;
    const removed = await discardUnavailableCheckpoint(failed.checkpointDigest);
    if (activeRuntime !== runtime || homeVisit !== visit) return;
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
    if (runtime.questBattle?.stoppingWaveInput) return fail("Wave の終了処理中です。");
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
            if (repaired.kind === "invalid_published_data") {
              sceneRetry.hidden = true;
              showSceneError(repaired.diagnostic, "PUBLISHED_SCENE_INVALID");
            } else {
              showError(repaired.error, "画面のデータを再取得できませんでした。", "SCENE_DOWNLOAD_FAILED");
            }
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
  if(!savedDeletion.ok)showError(savedDeletion.error, "データの削除状況を確認できませんでした。", "LOCAL_DELETION_STATUS_FAILED");
  if(savedDeletion.ok&&savedDeletion.value.control.pending){
    // Recovery must remain reachable even when a removed title asset cannot be prepared.
    runtime.server=new ServerRuntime(wasm,config);activeRuntime=runtime;
    deletionUI.setScene("title");document.querySelector("#startup").hidden=true;
    await deletionUI.open();pendingDispose=null;return ok(runtime);
  }
  startupTask(signal, "タイトル画面を準備しています…", 0, null);
  const indexed = await runtime.setIndex(sceneIndex);
  if (!indexed.ok) return {...indexed, code: "SCENE_INDEX_INVALID"};
  const entered = await runtime.transition("title", sceneVersion, sceneAssets.dictionaryGenerationId);
  if (!entered.ok) return {...entered,
    startupCode: "TITLE_DISPLAY_FAILED",
    startupMessage: "タイトル画面を表示できませんでした。画面に必要な画像や音声がそろっているか確認してください。"};
  runtime.server = new ServerRuntime(wasm, config);
  activeRuntime = runtime;
  economyUI.show();
  pendingDispose=null;
  document.querySelector("#startup").hidden = true;
  // Quest-only acquisition must not hold the home Scene behind an unavailable distribution.
  void (async () => {
    const economy = await boundary(refreshOfflineEconomy);
    if (activeRuntime !== runtime) return;
    if (!economy.ok) showError(economy.error, "所持データを読み込めませんでした。", "INVENTORY_READ_FAILED");
    if (activeRuntime === runtime) await prepareGameData(false, initiallyPrepared);
  })();
  return ok(runtime);

}

function stageAssetSelection(choice) {
  importChoice = choice;
  importSource.hidden = importStartActions.hidden = choice === null;
  importSource.textContent = choice ? `選択：${choice.name}` : "";
  importMove.hidden = !choice?.requestMove;
}

function cancelAssetImport() {
  if (!importJob || importJob.controller.signal.aborted) return;
  importJob.controller.abort();
  importCancel.disabled = true;
  importResult.textContent = "中止処理中…";
}

async function importCandidate(file, importFile, job, count, planned) {
  if (planned.hash === undefined && (file.name !== planned.name || file.size !== planned.size))
    return {...fail("計画時と素材の名前またはサイズが異なります。"),
      code: "ASSET_IMPORT_SELECTION_CHANGED"};
  const selection = planned.group ? {generationId: planned.generationId, hash: planned.hash, group: planned.group} : null;
  const signal = job.controller.signal;
  const attempt = options => boundary(() => importFile({file, plannedHash: planned.hash,
    selection, onSaving: job.onSaving, ...options}));
  let result = await attempt();
  if (result.ok && ["unmatched", "selection_required"].includes(result.value.status)) {
    const {generationId, hash} = result.value;
    const assignment = await choosePendingAssignment(file.name, result.value, job);
    signal.throwIfAborted();
    result = assignment === null ? ok({status: "skipped"}) :
      await attempt({pending: {...assignment, generationId, hash}});
  }
  if (result.ok && result.value.status === "overwrite_confirmation_required") {
    const {receipt} = result.value;
    const decision = job.overwrite === "ask" ? await chooseImportOverwrite(file.name, receipt, count, job) : job.overwrite;
    signal.throwIfAborted();
    result = decision === "overwrite" ? await attempt({confirmed: receipt}) : ok({status: "skipped"});
  }
  return result;
}

async function deleteMovedSources(completed, reader, signal) {
  if (!completed.length || !window.confirm(`取り込みが完了した ${completed.length} 件の元ファイルを削除しますか？`))
    return "";
  let removed = 0;
  let retained = 0;
  for (const {source, receipt} of completed) {
    if (signal.aborted) {
      retained = completed.length - removed;
      break;
    }
    try {
      await source.removeFile(reader, receipt.hash, signal);
      removed++;
    } catch (error) {
      retained++;
      importEntries.find(item => item.source === source).description += " " +
        userError("ASSET_IMPORT_SOURCE_DELETE_FAILED", "コピー済みです。元ファイルは削除できませんでした。", error);
    }
  }
  return `元ファイルを削除 ${removed}件 ／ 元ファイルを保持 ${retained}件`;
}

async function importRecoveryFiles(move = false, resume = null, stageOnly = false) {
  if (!recoveryAssets || importing || starting || !importChoice) return;
  const choice = importChoice;
  stageAssetSelection(null);
  importing = true;
  const job = {controller: new AbortController(), overwrite: "ask", lastProgress: -Infinity};
  importJob = job;
  const signal = job.controller.signal;
  const buttons = [recoveryFiles, recoveryFilePicker, recoveryFolder, recoveryFolderInput,
    recoveryZip, recoveryZipInput, pendingList, retry, redownload, dictionaryUnverified, document.querySelector("#reload")];
  const previouslyDisabled = buttons.map(button => button.disabled);
  for (const button of buttons) button.disabled = true;
  assetImportBack.disabled = true;
  importDetails.hidden = true;
  importEntries = [];
  importProgress.removeAttribute("value");
  importProgress.hidden = importCancel.hidden = false;
  importCancel.disabled = false;
  importResult.hidden = false;
  let total = null;
  let discovered = 0;
  let processed = 0;
  let stopped;
  let blockedRecovery = false;
  let reader;
  let moveResult = "";
  const completed = [];
  const progress = (message, force = false) => {
    if (signal.aborted) return;
    const now = performance.now();
    if (!force && now - job.lastProgress < 100) return;
    job.lastProgress = now;
    importResult.textContent = message;
  };
  try {
    if (move && (!choice.requestMove || await choice.requestMove() !== "granted"))
      throw Object.assign(new Error("The user did not grant access to remove external files"),
        {supportCode: "ASSET_IMPORT_MOVE_PERMISSION_REQUIRED"});
    progress("件数集計中…", true);
    const expected = await deletionGeneration();
    reader = await createAssetReader(signal);
    await withAssetImportJob(recoveryAssets, expected, signal, async (importFile, plan, preflight, place) => {
      const found = await choice.scan(signal, count => {
        discovered = count;
        progress(`件数集計中… ${count}件`);
      }, reader);
      signal.throwIfAborted();
      const onDirectResult = (source, outcome) => {
        if (outcome.result === "new_saved") {
          const [kind, description] = importOutcomes.dictionary_matched;
          importEntries.push({source, path: source.path, kind, description});
          if (move && source.removeFile) completed.push({source, receipt: {hash: outcome.sha256}});
        } else {
          importEntries.push({path: source.path, kind: "失敗",
            description: importFailure({code: outcome.reason, error: outcome.error},
              "ASSET_IMPORT_FAILED", "素材を保存できませんでした。")});
        }
        importProgress.value = ++processed;
      };
      const onStageResult = (source, outcome) => {
        const ready = outcome.state === "ready";
        importEntries.push({source, path: source.path, kind: ready ? "保留" : "失敗",
          description: ready ? "配置待ちに保存しました。" :
            importFailure({code: outcome.reason, error: outcome.error}, "ASSET_IMPORT_FAILED", "素材を保存できませんでした。")});
        importProgress.value = ++processed;
      };
      if (resume) {
        progress("未読込みの素材を照合中…", true);
        await resumeImportFiles({
          id: resume.id, attemptId: resume.attemptId, sourceKind: choice.kind ?? "file", label: choice.name, move,
          sources: found, signal, plan, preflight, place,
          onResult: resume.placementMode === "stage_only" ? onStageResult : onDirectResult,
          onTotal(count) {
            total = count;
            importProgress.hidden = count === 0;
            if (count) {
              importProgress.max = count;
              importProgress.value = 0;
            }
          },
        });
        if (move) moveResult = await deleteMovedSources(completed, reader, signal);
        return;
      }
      const candidates = [];
      for (const source of found) {
        const check = assetPolicy("assetImportCandidate", source.name, source.size);
        if (!check.ok) throw new Error(check.error);
        if (check.value === null) candidates.push(source);
        else importEntries.push({path: source.path, kind: "除外", description: excludedReasons[check.value]});
      }
      total = candidates.length;
      const totalBytes = candidates.reduce((sum, source) => sum + source.size, 0);
      importProgress.hidden = total === 0;
      if (total) {
        importProgress.max = total;
        importProgress.value = 0;
      }
      if (stageOnly && total > 0) {
        progress("素材を配置待ちに保存中…", true);
        await stageImportFiles({
          sourceKind: choice.kind ?? "file", label: choice.name, sources: candidates,
          excludedCount: found.length - total, signal,
          onResult: onStageResult,
        });
        return;
      }
      const size = Number.isSafeInteger(totalBytes)
        ? ` ／ ${choice.kind === "zip" ? "宣言展開サイズ合計" : "対象サイズ合計"} ${totalBytes.toLocaleString("ja-JP")} バイト` : "";
      progress(`取込計画の確認中… 対象 ${total}件 ／ 除外 ${found.length - total}件${size}`, true);
      const {planned, failure} = await planImportCandidates(candidates, {
        plan, preflight, signal, progress,
        onFailure: (source, attempt) => importEntries.push({path: source.path, kind: "失敗",
          description: importFailure(attempt, "ASSET_IMPORT_FAILED", "素材を確認できませんでした。")}),
        chooseGroup: (name, groups) => {
          importResult.textContent = "候補選択待ち…";
          return chooseImportGroup(name, groups, job);
        },
      });
      processed = importEntries.filter(item => item.kind !== "除外").length;
      if (failure) {
        blockedRecovery = failure.code === "ASSET_IMPORT_RECOVERY_REQUIRED";
        stopped = importFailure(failure, "ASSET_IMPORT_FAILED", "素材を確認できませんでした。");
        return;
      }
      const skipped = await chooseConflictingSources(planned, signal,
        (path, choices) => chooseInputConflict(path, choices, job));
      const direct = new Set(planned.filter(item => item.result.hash === undefined && !skipped.has(item)));
      if (direct.size) {
        progress("OPFSへ直接保存中…", true);
        await importDirectFiles({
          sourceKind: choice.kind ?? "file", label: choice.name, move, entries: [...direct],
          excludedCount: found.length - total, signal, place,
          onResult: onDirectResult,
        });
      }
      for (const item of planned) {
        if (direct.has(item)) continue;
        const {source, result: plan} = item;
        signal.throwIfAborted();
        progress(`読み込み・検証中… ${processed} / ${total}（${Math.floor(processed * 100 / total)}%）\n${source.path}`);
        job.onSaving = () => progress(`OPFSへ保存中… ${processed} / ${total}\n${source.path}`);
        const attempt = skipped.has(item) ? ok(ok({status: "skipped"})) :
          await boundary(() => source.useFile(file => importCandidate(file, importFile, job, total, plan)));
        const result = attempt.ok ? attempt.value : attempt;
        if (!result.ok && signal.aborted && result.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
        if (!result.ok) {
          const description = importFailure(result, "ASSET_IMPORT_FAILED", "素材を保存できませんでした。");
          importEntries.push({path: source.path, kind: "失敗", description});
          if (stopImportAfter(result)) {
            blockedRecovery = result.code === "ASSET_IMPORT_RECOVERY_REQUIRED";
            stopped = description;
            break;
          }
        } else {
          const [kind, description] = importOutcomes[result.value.status] ??
            ["失敗", userError("ASSET_IMPORT_RESULT_UNKNOWN", "取り込み結果を確認できませんでした。", result.value.status)];
          importEntries.push({source, path: source.path, kind, description});
          if (move && source.removeFile && result.value.receipt) completed.push({source, receipt: result.value.receipt});
        }
        importProgress.value = ++processed;
      }
      if (move && !stopped && !signal.aborted) moveResult = await deleteMovedSources(completed, reader, signal);
      else if (move) moveResult = `元ファイルを保持 ${completed.length}件`;
    }, reader.hash);
  } catch (error) {
    blockedRecovery = error?.supportCode === "ASSET_IMPORT_RECOVERY_REQUIRED";
    if (signal.aborted && error?.supportCode !== "ASSET_IMPORT_RECOVERY_REQUIRED") {
      stopped = total === null ? `取り込みを中止しました。発見済み ${discovered}件` : "取り込みを中止しました。";
    } else if (error?.supportCode === "ASSET_IMPORT_FOLDER_READ_FAILED") {
      stopped = userError(error.supportCode, "フォルダー内のファイルを確認できませんでした。フォルダーを選び直してください。", error);
    } else {
      stopped = importFailure({code: error?.supportCode, reason: error?.reason, error,
        kind: error?.name === "QuotaExceededError" ? "storage_full" : undefined},
      "ASSET_IMPORT_FAILED", "素材を取り込めませんでした。");
    }
  } finally {
    reader?.close();
    if (signal.aborted && !stopped) stopped = "取り込みを中止しました。";
    if (move && !moveResult) moveResult = `元ファイルを保持 ${completed.length}件`;
    importResult.textContent = [importSummary(importEntries, total, stopped), moveResult].filter(Boolean).join("\n");
    importPage = 0;
    importDetails.hidden = importEntries.length === 0;
    renderImportPage(importEntries, importPage);
    importCancel.hidden = true;
    overwritePolicy.hidden = overwriteReset.hidden = true;
    importProgress.hidden = true;
    buttons.forEach((button, index) => {button.disabled = previouslyDisabled[index];});
    if (blockedRecovery) {
      assetRecoveryControls.hidden = true;
      recoveryRetryActions.hidden = false;
      retry.textContent = "復旧を再試行";
      redownload.hidden = true;
    }
    assetImportBack.disabled = blockedRecovery;
    recoveryFiles.value = recoveryZipInput.value = recoveryFolderInput.value = "";
    importJob = null;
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
  const result = await boundary(async () => Promise.all([listPendingAssets(), listWaitingImportJobs()]));
  if (recoveryAssets !== source) return;
  pendingList.disabled = false;
  if (!result.ok) {
    output.textContent = userError("PENDING_ASSETS_READ_FAILED", "保留中の素材を読み込めませんでした。", result.error);
    return;
  }
  const [assets, jobs] = result.value;
  const rows = jobs.map(job => {
    const row = document.createElement("p");
    const status = {
      paused: "中断", source_unavailable: "入力を利用できません", storage_failed: "空き容量を確認してください",
      awaiting_placement: "配置待ち", recovery_required: "復旧が必要です",
    }[job.status];
    const unread = job.enumerated ? `未読込み ${job.unread} 件` : `列挙未完了（判明済みの未読込み ${job.unread} 件）`;
    const reselect = job.unread || !job.enumerated ? "。元データの再選択が必要です" : "";
    row.textContent = `${job.label} — ${status}。配置待ち ${job.ready} 件、${unread}、処理済み ${job.finished} 件${reselect}。`;
    if (job.ready > 0 && job.enumerated && job.status !== "recovery_required") {
      const place = document.createElement("button");
      place.type = "button";
      place.textContent = "配置待ちをすべて配置";
      place.onclick = () => void placeWaitingAssets(job);
      const select = document.createElement("button");
      select.type = "button";
      select.textContent = "選択して配置";
      select.onclick = () => void selectWaitingAssets(job);
      row.append(" ", place, " ", select);
    }
    if ((!job.enumerated || job.unread > 0) &&
        ["paused", "source_unavailable", "storage_failed"].includes(job.status)) {
      const resume = document.createElement("button");
      resume.type = "button";
      resume.textContent = "選択した元データで再開";
      resume.onclick = () => {
        if (!importChoice || (importChoice.kind ?? "file") !== job.sourceKind) {
          importResult.hidden = false;
          importResult.textContent = "先に取り込み元と同じ種類のファイル・フォルダー・ZIPを選択してください。";
          return;
        }
        if (window.confirm("選択した元データで未読込みの素材を再開しますか？ ハッシュが未記録の素材は、今回選択した内容を検証して使用します。"))
          void importRecoveryFiles(job.move, job);
      };
      row.append(" ", resume);
    }
    return row;
  });
  for (const {id, name, category, targetId, status, issue} of assets) {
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
    rows.push(row);
  }
  output.replaceChildren(...rows);
  if (rows.length === 0) output.textContent = "配置待ちや中断した取り込みはありません。";
}

async function selectWaitingAssets(job) {
  if (starting || importing) return;
  const listed = await boundary(() => readReadyPlacement(job.id, job.attemptId));
  if (!listed.ok || !listed.value.items.length) {
    importResult.hidden = false;
    importResult.textContent = "配置待ちの素材が更新されました。一覧を開き直してください。";
    return;
  }
  const dialog = document.querySelector("#recovery-ready-selection");
  if (dialog.open) return;
  const list = document.querySelector("#recovery-ready-items");
  const status = document.querySelector("#recovery-ready-status");
  const previous = document.querySelector("#recovery-ready-prev");
  const next = document.querySelector("#recovery-ready-next");
  const apply = document.querySelector("#recovery-ready-apply");
  const items = listed.value.items;
  const selected = new Set();
  const pageSize = 25;
  let offset = 0;
  const updateStatus = () => {
    status.textContent = `${offset + 1}–${Math.min(offset + pageSize, items.length)} / ${items.length} 件、選択 ${selected.size} 件`;
    apply.disabled = selected.size === 0;
  };
  const render = () => {
    list.replaceChildren(...items.slice(offset, offset + pageSize).map(item => {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = selected.has(item.import_id);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(item.import_id);
        else selected.delete(item.import_id);
        updateStatus();
      };
      label.append(checkbox, ` ${item.source_relative_path}（${item.size_bytes.toLocaleString("ja-JP")} バイト）`);
      const row = document.createElement("p");
      row.append(label);
      return row;
    }));
    previous.disabled = offset === 0;
    next.disabled = offset + pageSize >= items.length;
    updateStatus();
  };
  previous.onclick = () => { offset -= pageSize; render(); };
  next.onclick = () => { offset += pageSize; render(); };
  render();
  if (await importDialog(dialog) === "apply" && selected.size) await placeWaitingAssets(job, [...selected]);
}

async function placeWaitingAssets(job, selectedIds = null) {
  if (!recoveryAssets || starting || importing) return;
  importing = true;
  const controller = new AbortController();
  importJob = {controller};
  importCancel.disabled = false;
  importCancel.hidden = false;
  importResult.hidden = false;
  importResult.textContent = "配置待ちの素材を照合中…";
  try {
    let failed = 0;
    const result = await withAssetImportJob(recoveryAssets, await deletionGeneration(), controller.signal,
      (_importFile, _plan, _preflight, place, readyPlan) => placeReadyImports({
        id:job.id, attemptId:job.attemptId, selectedIds, signal:controller.signal, readyPlan, place,
        chooseGroup: (name, groups) => chooseImportGroup(name, groups, importJob),
        approveOverwrite: async (name, receipt) => await chooseImportOverwrite(name, receipt, 1, importJob) === "overwrite",
        onResult(_source, outcome) { if (outcome.result === "failed") failed++; },
      }));
    importResult.textContent = `配置 ${result.placed} 件、配置待ち ${result.waiting} 件、失敗 ${failed} 件。`;
  } catch (error) {
    importResult.textContent = controller.signal.aborted ? "配置を中止しました。"
      : importFailure({code:error.supportCode, reason:error.reason, error},
        "ASSET_PLACEMENT_FAILED", "配置待ちの素材を配置できませんでした。");
  } finally {
    importing = false;
    importJob = null;
    importCancel.hidden = true;
  }
  await showPendingAssets();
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

async function selectRecoveryFolder() {
  if (typeof window.showDirectoryPicker !== "function") {
    recoveryFolderInput.click();
    return;
  }
  try {
    const directory = await window.showDirectoryPicker({mode: "read"});
    const canMove = typeof directory.requestPermission === "function"
      && typeof directory.queryPermission === "function" && typeof directory.removeEntry === "function";
    stageAssetSelection({name: directory.name, kind: "folder",
      requestMove: canMove ? () => directory.requestPermission({mode: "readwrite"}) : null,
      async scan(signal, onFound) {
      try {
        return await countImportDirectory(directory, signal, onFound);
      } catch (error) {
        signal.throwIfAborted();
        throw Object.assign(new Error("Could not enumerate files in the selected folder", {cause: error}),
          {supportCode: "ASSET_IMPORT_FOLDER_READ_FAILED"});
      }
    }});
  } catch (error) {
    if (error.name === "AbortError") return;
    importResult.hidden = false;
    importResult.textContent = userError("ASSET_IMPORT_FOLDER_OPEN_FAILED",
      "フォルダーを開けませんでした。ファイルかZIPを追加することもできます。", error);
  }
}

retry.addEventListener("click", () => initialize(false));
installAssetRepairControls({
  message, repairPickers, repairFilePicker, repairFileInput, repairFolderPicker, repairFolderInput,
  repairZipPicker, repairZipInput,
  canRepair: () => !starting && !importing && Boolean(repairAssets),
  getRepairAssets: () => repairAssets,
  setImporting: value => { importing = value; },
  onRestored: () => initialize(false),
});
startupDownloadCancel.addEventListener("click", () => {
  if (!startupDownload || startupDownloadCancel.disabled) return;
  startupDownloadCancel.disabled = true;
  startupDownload.abort();
  message.textContent = "中止処理中…";
});
recoveryFilePicker.addEventListener("click", () => recoveryFiles.click());
recoveryFiles.addEventListener("change", () => {
  const file = recoveryFiles.files[0];
  if (file) stageAssetSelection({name: file.name, scan: () => selectedFiles([file])});
  recoveryFiles.value = "";
});
recoveryFolder.addEventListener("click", () => void selectRecoveryFolder());
recoveryFolderInput.addEventListener("change", () => {
  const files = [...recoveryFolderInput.files];
  if (files.length) stageAssetSelection({
    name: files[0].webkitRelativePath.split("/")[0],
    kind: "folder",
    scan: () => selectedFiles(files),
  });
  recoveryFolderInput.value = "";
});
recoveryZip.addEventListener("click", () => recoveryZipInput.click());
recoveryZipInput.addEventListener("change", () => {
  const archive = recoveryZipInput.files[0];
  if (archive) stageAssetSelection({name: archive.name, kind: "zip", async scan(signal, onFound, reader) {
    const entries = await reader.zip(archive, signal, onFound);
    return entries.map(location => {
      const {path, uncompressed: size} = location.entry;
      const name = path.split("/").at(-1);
      return {
        name, size, path, useFile: use => reader.withZipEntry(archive, location, signal, use),
        openDirect: () => ({name, size,
          streamChunks: (inputSignal, use) => streamZipEntry(archive, location, inputSignal, use)}),
      };
    });
  }});
  recoveryZipInput.value = "";
});
document.querySelector("#recovery-import-start").addEventListener("click", () => void importRecoveryFiles());
document.querySelector("#recovery-import-stage").addEventListener("click", () => void importRecoveryFiles(false, null, true));
importMove.addEventListener("click", () => {
  if (window.confirm("ゲーム内へファイルの移動はゲーム終了時に消える可能性がある。移動を開始しますか？"))
    void importRecoveryFiles(true);
});
document.querySelector("#recovery-import-selection-cancel").addEventListener("click", () => stageAssetSelection(null));
document.querySelector("#recovery-import-prev").addEventListener("click", () => { importPage--; renderImportPage(importEntries, importPage); });
document.querySelector("#recovery-import-next").addEventListener("click", () => { importPage++; renderImportPage(importEntries, importPage); });
importCancel.addEventListener("click", cancelAssetImport);
function openTitleAssetImport() {
  if (starting || importing || !recoveryAssets || activeRuntime?.active?.scene !== "title")
    return fail("現在はアセットの追加を開けません。");
  message.textContent = "アセットの追加";
  startupLoadingImage.hidden = true;
  document.querySelector("#startup").hidden = false;
  showAssetImport(true);
  return ok(null);
}
assetAddTitle.addEventListener("click", openTitleAssetImport);
assetImportBack.addEventListener("click", () => {
  if (importing) return;
  stageAssetSelection(null);
  document.querySelector("#startup").hidden = true;
});
assetSettings.addEventListener("toggle", async () => {
  if (!assetSettings.open) return;
  allowAssetOverwrite.disabled = true;
  const result = await boundary(assetPreferences);
  if (result.ok) allowAssetOverwrite.checked = result.value.allow_user_asset_override === true;
  else assetSettingsStatus.textContent = storageError(result, "ASSET_SETTINGS_READ_FAILED", "素材の設定を読み込めませんでした。");
  allowAssetOverwrite.disabled = !result.ok;
});
allowAssetOverwrite.addEventListener("change", async () => {
  const allow = allowAssetOverwrite.checked;
  if (allow && !window.confirm("上書きした素材は元に戻せません。既存の素材の上書きを許可しますか？")) {
    allowAssetOverwrite.checked = false;
    return;
  }
  allowAssetOverwrite.disabled = true;
  const result = await boundary(() => saveAssetPreference("allow_user_asset_override", allow));
  if (!result.ok) allowAssetOverwrite.checked = !allow;
  assetSettingsStatus.textContent = result.ok ? "保存しました。" :
    storageError(result, "ASSET_SETTINGS_SAVE_FAILED", "素材の設定を保存できませんでした。");
  allowAssetOverwrite.disabled = false;
});
overwriteReset.addEventListener("click", () => {
  if (!importJob) return;
  importJob.overwrite = "ask";
  updateOverwritePolicy(importJob);
});
pendingList.addEventListener("click", () => void showPendingAssets());
redownload.addEventListener("click", () => initialize(true));
dictionaryUnverified.addEventListener("click", async () => {
  if (window.confirm("配布元の SHA-256 と照合しません。辞書の形式と保存先を検証して取得を続けますか？")) {
    dictionaryUnverified.disabled = true;
    const result = await boundary(() => saveAssetPreference("verify_asset_dictionary_sha256", false));
    dictionaryUnverified.disabled = false;
    if (result.ok) void initialize(false, true);
    else message.textContent = storageError(result, "ASSET_SETTINGS_SAVE_FAILED", "素材の設定を保存できませんでした。");
  }
});
document.querySelector("#reload").addEventListener("click", () => location.reload());
initialize();
