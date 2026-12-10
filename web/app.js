import {ServerRuntime} from "./api/server-runtime.js";
import {installAudioSettings, readAudioSettings} from "./audio/audio-settings.js";
import {installSceneRetry} from "./scene/scene-retry.js";
import {prepareSceneRuntime} from "./scene/scene-startup.js";
import {displayInitialProgressScene} from "./scene/initial-progress-scene.js";
import {validateStaticSources} from "./data/data-validation.js";
import {boundary, fail, ok} from "./shared/io.js";
import {userError} from "./shared/user-error.js";
import {bootstrapRecoveryUrl} from "./shared/distribution-url.js";
import {prepareDistribution} from "./data/distribution.js";
import {installClientBuildUpdate, STARTUP_UPDATE_CHECK_TIMEOUT_MS} from "./data/client-build-update.js";
import {readActiveClientVersion, readSavedClientBuild, resolveStartupBuild, syncActiveBuildDictionary} from "./data/client-build-startup.js";
import {selectClientBuild} from "./data/client-build-storage.js";
import {recoverBuildDictionary} from "./data/client-build-dictionary-journal.js";
import {recordInitialClientBuild} from "./data/client-build-initial.js";
import {reportError, setErrorLogClientIdentity} from "./shared/error-log.js";
import {GameAssets} from "./data/game-assets.js";
import {showMasterDiagnostics} from "./data/game-data-diagnostics.js";
import {checkGameplayEntry, checkOnlineFormationEntry, checkSavedTitle, prepareStartupGameData} from "./data/startup-game-data.js";
import {createStartupProgress, showStartupDistributionStatus, showStartupRecovery,
  watchStartupPreparation} from "./data/startup-recovery-ui.js";
import {checkAndActivateGameDataRevision} from "./data/game-data-revision.js";
import {createGameDataStatus} from "./data/game-data-status.js";
import {createGameDataPreparation} from "./data/game-data-preparation.js";
import {prepareStartupDictionaries} from "./data/startup-dictionaries.js";
import {repairSavedDictionaryRelease} from "./data/dictionary-release.js";
import {applyPublishedDictionary} from "./data/dictionary-release-apply.js";
import {withAssetImportJob} from "./data/asset-operation-recovery.js";
import {installAssetImportInputs} from "./data/asset-import-inputs.js";
import {createAssetImportScreen, disableImportControls} from "./data/asset-import-screen.js";
import {installAssetSettingsUI} from "./data/asset-settings-ui.js";
import {createAssetImportDialogs} from "./data/asset-import-dialogs.js";
import {describeImportInterruption, importFailure, importPausedMessage} from "./data/asset-import-errors.js";
import {prepareStartupLocalAssets} from "./data/startup-local-assets.js";
import {createImportMove} from "./data/asset-import-move.js";
import {showPendingAssets as showPendingAssetsUI} from "./data/pending-assets-ui.js";
import {placeReadyAssets, previewWaitingAssetDiscard, selectReadyAssets} from "./data/asset-ready-ui.js";
import {reconcilePendingAsset} from "./data/pending-asset-resolution.js";
import {chooseConflictingSources, planImportCandidates, runPlannedImportPhases, savePlannedImports,
  selectImportCandidates, stopImportAfter} from "./data/asset-import-plan.js";
import {missingInitialScenePaths} from "./data/initial-scene-import.js";
import {isPlacedImportResult} from "./data/asset-import-records.js";
import {createImportProgress, describeDirectImport, describeImportFailure, describeImportStop, describeSavedImport,
  describeStagedImport, excludedReasons, importSummary} from "./data/asset-import-results.js";
import {importCharacterNames} from "./data/character-name-import.js";
import {createAssetReader} from "./data/asset-import-worker-client.js";
import {generation as deletionGeneration, offlineTransaction} from "./data/offline-store.js";
import {installOfflineEconomyUI} from "./data/offline-economy-ui.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {QuestPartyView} from "./quest/quest-party-view.js";
import {createQuestRecovery} from "./quest/quest-recovery.js";
import {mountQuestRecoveryUI} from "./quest/quest-recovery-ui.js";
import {resumeImportFiles, stageImportFiles} from "./data/asset-import-controller.js";
import {installAssetRepairControls} from "./data/asset-repair-ui.js";
import {QuestRewardView} from "./quest/quest-reward-view.js";
import {installQuestResults} from "./quest/quest-results.js";
import {QuestDefeatView} from "./quest/quest-defeat-view.js";
import {QuestSelectionView} from "./quest/quest-selection-view.js";
import {installOfflineQuestEntry} from "./quest/offline-quest-entry.js";
import {questAdmissionLoading} from "./quest/quest-admission-loading.js";
import {decodeScene} from "./scene/scene-schema.js";
import {installOfflineHomeView} from "./quest/offline-home-view.js";
import {readQuestRecovery} from "./quest/quest-storage.js";
import {installQuestBattleScene} from "./quest/quest-battle-scene.js";
import {installLocalControllers} from "./quest/local-controllers.js";
import {createOfflineSceneVisit, installOfflineSceneActions} from "./quest/offline-scene-actions.js";
import {rustCore, setRustCore} from "./shared/rust-core.js";

const message = document.querySelector("#message");
const startupProgress = document.querySelector("#startup-progress");
const startupLoadingImage = document.querySelector("#startup-loading-image");
const startupProgressCount = document.querySelector("#startup-progress-count");
const startupProgressBytes = document.querySelector("#startup-progress-bytes");
const startupProgressUI = createStartupProgress({
  message, progress: startupProgress, count: startupProgressCount, byteCount: startupProgressBytes,
});
const {update: startupTask} = startupProgressUI;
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
const openSettings = document.querySelector("#open-settings");
const assetSettings = document.querySelector("#asset-settings");
let audioSettings;
const allowAssetOverwrite = document.querySelector("#allow-asset-overwrite");
const assetSettingsStatus = document.querySelector("#asset-settings-status");
const redownload = document.querySelector("#redownload");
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
let applyingDictionary = false;
let pendingDictionaryRelease = null;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;
let pendingDispose = null;
let recoveryAssets = null;
let initialImportScene = null;
const initialAcquisition = location.hash === "#initial-preparation";
if (initialAcquisition) {
  const initialPreparationUrl = new URL(location.href);
  initialPreparationUrl.hash = "";
  history.replaceState(history.state, "", initialPreparationUrl);
}
let repairAssets = null;
let importing = false;
let startupDownload = null;
let importChoice = null;
let importJob = null;
let importEntries = [];

export function currentRuntime() { return activeRuntime; }

const questPartyMessages = {
  QUEST_PARTY_NOT_CONFIGURED: "クエストの編成を保存してから開始してください。",
  QUEST_PARTY_CONFLICT: "編成が更新されました。編成を確認してから、もう一度開始してください。",
  QUEST_PARTY_SCHEMA_UNSUPPORTED: "保存したクエストの編成は、このバージョンでは使えない形式です。",
  QUEST_PARTY_MASTER_UNAVAILABLE: "保存した編成を確認するためのゲームデータがそろっていません。",
  QUEST_PARTY_INVALID: "保存したクエストの編成の内容を確認できませんでした。",
};

async function initialize(networkOnly = false) {
  if (starting || importing) return;
  starting = true;
  const updateDeadline = performance.now() + STARTUP_UPDATE_CHECK_TIMEOUT_MS;
  setErrorLogClientIdentity(null);
  document.querySelector("#active-client-version").textContent = "Client バージョン未確定";
  retry.textContent = "タイトルを再試行";
  retry.disabled = false;
  redownload.hidden = false;
  redownload.textContent = "配布データを再ダウンロード";
  document.querySelector("#startup-distribution-status").hidden = true;
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), null);
  const controller = new AbortController();
  startupDownload = controller;
  startupDownloadCancel.hidden = true;
  startupDownloadCancel.disabled = false;
  startupErrorContext.hidden = true;
  startupProgressUI.reset();
  recoveryAssets = null;
  initialImportScene = null;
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
  message.textContent = networkOnly ? "起動用データを確認しています…" : "ダウンロードチェック中";
  const watchdog = networkOnly ? null : watchStartupPreparation(updateDeadline, () => {
    if (!startupDownloadCancel.hidden) return;
    startupProgressUI.suspend();
    if (startupLoadingImage) startupLoadingImage.hidden = true;
    recovery.hidden = false;
    recoveryDescription.textContent = "保存済みデータの確認が終わるまでお待ちください。";
    retry.disabled = true;
    redownload.hidden = true;
    message.textContent = "保存済みデータを確認中です。";
  });
  const result = await boundary(() => start(networkOnly, controller.signal, updateDeadline));
  watchdog?.stop();
  startupDownload = null;
  startupDownloadCancel.hidden = true;
  if (startupLoadingImage) startupLoadingImage.hidden = true;
  startupProgressUI.finish();
  const outcome = result.ok ? result.value : result;
  showStartupDistributionStatus(outcome);
  if (!outcome.ok) {
    retry.disabled = false;
    redownload.hidden = false;
    if (document.body?.inert) document.body.inert = false;
    activeRuntime?.server?.destroy();
    const dispose=pendingDispose??activeRuntime?.disposeLocalControllers;
    dispose?.();pendingDispose=null;activeRuntime=null;
    activeView?.destroy();activeView=null;
    activeAudio?.destroy();activeAudio=null;
    showStartupRecovery(outcome, {
      signal: controller.signal, startupPhase: startupProgressUI.phase,
      retry, redownload, recoveryDescription, message, startupErrorContext,
      repairAssets, repairFilePicker, repairFolderPicker, repairFolderInput, repairZipPicker,
    });
    showAssetImport(false);
  }
  starting = false;
  if (outcome.ok && pendingDictionaryRelease) void applyDictionaryUpdate(pendingDictionaryRelease);
}

const assetImportScreen = createAssetImportScreen({
  recovery, assetRecoveryControls, assetRecoveryHelp, recoveryFiles, recoveryFilePicker, pendingList,
  recoveryZip, recoveryZipInput, recoveryFolder, recoveryFolderInput, recoveryDescription, recoveryRetryActions,
  assetImportBack, importSource, importStartActions, importMove,
});

function showAssetImport(fromTitle) {
  assetImportScreen.show(fromTitle, recoveryAssets !== null);
}

let validateDistributionSources;
function stopActiveRuntime() {
  activeRuntime?.server?.destroy();
  activeRuntime?.disposeLocalControllers();
  activeRuntime = null;
  activeView?.destroy();
  activeView = null;
  activeAudio?.destroy();
  activeAudio = null;
}

const setActiveClientBuild = installClientBuildUpdate(
  () => !starting && !applyingDictionary && !importing && !audioSettings?.busy && !assetSettingsUI.busy && (!activeRuntime ||
    (!activeRuntime.loading && ["title", "home"].includes(activeRuntime.active?.scene) &&
      activeRuntime.server?.session.state.kind === "guest")),
  stopActiveRuntime,
  release => {
    pendingDictionaryRelease = release;
    void applyDictionaryUpdate(release);
  });

async function start(networkOnly, signal, updateDeadline) {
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
    exception:wasmAttempt.exception, logContext:{stage:"initialize_wasm", path:"pkg/reorsg_client.js"},
    startupCode: "WASM_INITIALIZE_FAILED",
    startupMessage: "ゲームの実行に必要な WebAssembly を読み込めませんでした。ページを再読み込みしてください。"};
  const wasm = wasmAttempt.value;
  const pageId = Number(document.querySelector('meta[name="client-build-id"]')?.content);
  const startupBuild = await resolveStartupBuild(pageId);
  if (!startupBuild.ok) return startupBuild;
  if (startupBuild.value?.pending) return fail("試験起動中はゲームを開始できません。");
  const versioned = startupBuild.value?.active ?? null;
  selectClientBuild(versioned);
  validateDistributionSources ??= (files, unavailable, scenePaths) =>
    validateStaticSources(wasm, files, unavailable, scenePaths);
  setRustCore(wasm);
  await recoverBuildDictionary();
  await syncActiveBuildDictionary(versioned);
  const saved = versioned ?? await readSavedClientBuild(pageId).catch(() => null);
  let updateCheck = saved ? setActiveClientBuild(saved, updateDeadline) : null;
  const localRecovery = await prepareStartupLocalAssets(assets => { repairAssets = assets; });
  if (!localRecovery.ok) return localRecovery;
  recoveryAssets = localRecovery.value;
  let firstConnection = false;
  const distribution = await prepareDistribution({networkOnly,
    signal,
    activeBuild:versioned,
    clientBuildId: document.querySelector('meta[name="client-build-id"]')?.content || null,
    validateCandidate: validateDistributionSources,
    onInitial() { firstConnection = true; startupDownloadCancel.hidden = false; },
    onProgress: (task, completed, total, bytes) => startupTask(signal, task, completed, total, bytes),
  });
  if (!distribution.ok) return distribution;
  const version = await readActiveClientVersion(versioned, startupBuild.value?.interrupted);
  if (version !== null) document.querySelector("#active-client-version").textContent = `Client バージョン ${version}`;
  const activeBuild = {
    id: pageId,
    manifestHash: distribution.value.version,
    cacheName:versioned?.cacheName,
    active_revision:versioned?.active_revision,
  };
  if (!saved) updateCheck = setActiveClientBuild(activeBuild, updateDeadline);
  const {runtimeConfig: config, sceneIndex, gameAssetsSource: source} = distribution.value;
  if (!networkOnly && (firstConnection || initialAcquisition && versioned?.active_revision === 1))
    initialImportScene = {readScene:distribution.value.readScene, index:sceneIndex, version:distribution.value.version};
  const savedDeletion = await boundary(() => offlineTransaction((_state, control) => ({answer:{control}})));
  if (!savedDeletion.ok || !savedDeletion.value.control.pending) {
    const prepared = await prepareStartupDictionaries({
      sceneAssets: recoveryAssets, source, metadata: distribution.value.gameAssetsMetadata,
      networkOnly, signal,
      onCancelable: () => { startupDownloadCancel.hidden = false; },
      onDownload: () => {
        message.textContent = "素材辞書を取得して検証しています…";
      },
      onProgress: (task, completed, total) => startupTask(signal, task, completed, total),
    });
    if (!prepared.ok) return prepared;
  }
  signal.throwIfAborted();
  if (config.entry_scene !== "title")
    return {...fail("The startup scene is not title"),
      startupCode: "STARTUP_SCENE_INVALID",
      startupMessage: "起動用の画面設定に問題があります。ゲームデータを再ダウンロードしてください。"};
  const gameAssets = new GameAssets(wasm, source, distribution.value.version,
    () => activeRuntime?.server?.session.state.player_id ?? null, distribution.value.gameAssetsMetadata, versioned);
  const pendingDeletion = savedDeletion.ok && savedDeletion.value.control.pending;
  const startupProgress = (task, completed, total, bytes) => startupTask(signal, task, completed, total, bytes);
  const preparedGameData = await prepareStartupGameData({
    gameAssets, files: distribution.value.files, readScene: name => distribution.value.readScene(name),
    wasm, recoveryAssets, hasSource: source !== null, networkOnly, pendingDeletion, firstConnection,
    signal, startupDownloadCancel,
    onProgress:startupProgress,
    onFallbackFailure(failure) {
      reportError("CHARACTER_FALLBACK_LOAD_FAILED", {component:"distribution", operation:"prepare_title",
        exception:failure.exception, detail:{path:failure.path, diagnostic:failure.diagnostic}});
    },
    async onVerifiedInitial() {
      if (versioned) return;
      const saved = await recordInitialClientBuild(pageId, distribution.value.version, startupProgress);
      if (!saved.ok) reportError("CLIENT_BUILD_INITIAL_SAVE_FAILED", {
        component:"distribution", operation:"save_first_build", exception:saved.exception,
        detail:{stage:"save_first_build", path:saved.path, diagnostic:saved.diagnostic,
          actual_build_id:pageId, manifest_sha256:distribution.value.version},
      });
    },
  });
  if (initialImportScene && preparedGameData.initialTitlePending) initialImportScene.allowAutomaticTitle = true;
  if (!preparedGameData.ok) return preparedGameData;
  const initiallyPrepared = preparedGameData.value;
  activeRuntime?.server.destroy();
  activeRuntime?.disposeLocalControllers();
  activeRuntime = null;
  activeView?.destroy();
  activeAudio?.destroy();
  const sceneSetup = await prepareSceneRuntime(wasm, distribution.value, {
    onAudio: audio => { activeAudio = audio; },
    onView: view => { activeView = view; },
  });
  if (!sceneSetup.ok) return sceneSetup;
  const {runtime, view, audio, sceneAssets, questSceneTransition, sceneErrors, showError, showSceneError} = sceneSetup.value;
  audioSettings ??= installAudioSettings(document.querySelector("#audio-settings"), assetSettings, () => activeAudio);
  audioSettings.load(audio, await readAudioSettings());
  if (!pendingDeletion) {
    const dictionaries = await boundary(() => sceneAssets.prepareDictionaries());
    if (!dictionaries.ok) {
      if (!versioned || networkOnly) return {...dictionaries,
        startupCode:"ASSET_DICTIONARY_UNAVAILABLE",
        startupMessage:"タイトル画面で使用する素材辞書を読み込めませんでした。",
        logContext:{stage:"prepare_title_dictionaries"},
      };
      reportError(dictionaries.code ?? "ASSET_DICTIONARY_UNAVAILABLE", {
        component:"distribution", operation:"prepare_title_dictionaries", exception:dictionaries.exception,
        detail:{path:dictionaries.exception?.assetPath},
      });
    }
    signal.throwIfAborted();
  }
  runtime.gameAssets = gameAssets;
  view.checkEntry = (name, signal) => checkGameplayEntry(name, sceneAssets, gameAssets, runtime.server?.session, signal);
  const sceneTicketCurrent = view.isCurrent;
  view.isCurrent = ticket => sceneTicketCurrent(ticket) &&
    checkOnlineFormationEntry(ticket.name, runtime.server?.session).ok;
  runtime.questParty = new QuestPartyStorage(text => runtime.gameAssets.validateQuestParty(text),
    () => runtime.gameAssets.questCatalogRevision);
  const repairResultScene = () => distribution.value.repairScene("result_quest", (bytes, name) =>
    decodeScene(wasm, bytes, name, {fatal:true}));
  const localControllers = installLocalControllers(runtime, view, audio, showError, {
    openSettings, assetSettings, repairResultScene,
  });
  const {deletionUI} = localControllers;
  pendingDispose = runtime.disposeLocalControllers;
  const dataRetry = document.querySelector("#game-data-retry");
  const isCurrentRuntime = () => activeRuntime === runtime;
  const dataStatus = createGameDataStatus({
    dataRetry, current: isCurrentRuntime, source,
    checkGameDataRevision: () => checkGameDataRevision(), redownload: () => prepareGameData(true),
  });
  const economyUI = installOfflineEconomyUI(runtime, {
    current: isCurrentRuntime, showError,
    repairGameData: redownload => {
      if (dataRetry.disabled) return fail("ゲームデータを確認中です。");
      return redownload ? prepareGameData(true, undefined, ["gacha_json"]) : checkGameDataRevision();
    },
  });
  const {refreshOfflineEconomy} = economyUI;
  const {getHomeVisit, installCommit} = createOfflineSceneVisit();
  let prepareQuestBattle = null;
  const questRecoveryUI = mountQuestRecoveryUI(runtime, {
    getBattleEntry: () => prepareQuestBattle,
  });
  const {setStatus, showQuestRecovery} = questRecoveryUI;
  const checkGameDataRevision = () => checkAndActivateGameDataRevision({
    gameDataIdentity: distribution.value.gameDataIdentity, gameAssets: runtime.gameAssets,
    activeBuild,
    current: isCurrentRuntime, chooseImportGroup, validateDistributionSources, wasm, sceneAssets,
  });
  const sceneVersion = distribution.value.version;
  const enterQuestScene = (name, stage) => runtime.active?.scene === name ? ok(null)
    : runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, questSceneTransition, stage);
  const questLoadingStatus = document.querySelector("#quest-loading-status");
  const runAdmission = questAdmissionLoading({
    runtime, enterScene:enterQuestScene, authorization:questSceneTransition,
    firstFrameTime:loading => view.current?.scene === loading ? view.current.firstDrawAt : undefined,
    setStatus(message) {
      questLoadingStatus.textContent = message;
      questLoadingStatus.hidden = !message;
    },
    reportTimeout:failure => {
      reportError(failure.code, {component:"quest", operation:"admission", detail:failure.timeoutDetail});
      showError(failure.timeoutDetail, failure.userMessage, failure.code);
    },
  });
  const returnHome = () => runtime.transition("home", sceneVersion, sceneAssets.dictionaryGenerationId);
  runtime.returnForQuestRecovery = name => {
    if (!view.renderer.restoreFailed) return runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId);
    if (!isCurrentRuntime()) return fail("画面が変更されました。");
    const target = bootstrapRecoveryUrl(location.href, "quest");
    stopActiveRuntime();
    location.replace(target.href);
    return ok(null);
  };
  const homeView = installOfflineHomeView(runtime, {current:isCurrentRuntime});
  const checkEntry = view.checkEntry;
  view.checkEntry = async (name, signal) => {
    signal?.throwIfAborted();
    if (runtime.active?.scene === "home" && !["home", "title", "result_quest"].includes(name)) {
      const recovery = await readQuestRecovery();
      if (!recovery.ok) return recovery;
      if (recovery.value.kind === "reward") return fail("先にクエストの確定報酬を確認してください。");
    }
    return checkEntry(name, signal);
  };
  const questSelection = new QuestSelectionView(document.querySelector("#offline-quest-selection"),
    (id, revision) => runRepairableSceneAction(() => runtime.startOfflineQuest(id, revision)),
    checkGameDataRevision,
    () => dataRetry.disabled ? fail("ゲームデータを確認中です。")
      : prepareGameData(true, undefined, ["quest_json", "quest_metadata_json"]));
  const partyView = new QuestPartyView(document.querySelector("#offline-quest-party"),
    runtime.questParty, () => runtime.gameAssets.questPartyCharacterAbilities(),
    saved => { runtime.questPartyState = saved; }, () => runtime.gameAssets.questCatalogRevision,
    () => runtime.questRecoveryReadOnly?.());
  const setSceneLoading = view.setLoading.bind(view);
  view.setLoading = (loading, overlay) => {
    partyView.panel.inert = loading;
    setSceneLoading(loading, overlay);
  };
  const canLeaveScene = view.canTransition;
  view.canTransition = (name, authorization) => {
    if (runtime.questRecoveryReadOnly?.())
      return fail("クエストの安全な停止を確認できないため、画面を切り替えられません。");
    const permitted = canLeaveScene(name, authorization);
    if (!permitted.ok) return permitted;
    const economy = economyUI.canLeave();
    if (!economy.ok) return economy;
    return partyView.editing ? partyView.requestClose() : ok(null);
  };
  runtime.registerQuestBattleEntry = prepare => {
    if (typeof prepare !== "function") return fail("クエストの戦闘画面を準備できません。");
    prepareQuestBattle = prepare;
    questSelection.refresh(runtime.gameAssets.questEntries, true, runtime.gameAssets.questCatalogRevision);
    if (getHomeVisit()) showQuestRecovery(runtime.questRecovery);
    return ok(null);
  };
  installQuestBattleScene(runtime, {
    sceneIndex,
    enterScene: (name, authorization = questSceneTransition, stage) =>
      runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, authorization, stage),
    currentScene: () => activeRuntime === runtime ? runtime.active : null,
  });
  const enterQuest = installOfflineQuestEntry(runtime, {
    partyView,
    current: isCurrentRuntime,
    getHomeVisit,
    getGeneration: () => sceneAssets.dictionaryGenerationId,
    checkReady: (name, generation, signal) => runtime.checkReady(name, sceneVersion, generation, signal),
    getBattleEntry: () => prepareQuestBattle,
    questPartyMessages, sceneErrors, showError, runAdmission,
  });
  installOfflineSceneActions(runtime, {
    current: isCurrentRuntime,
    questSceneTransition,
    enterQuestScene: name => enterQuestScene(name),
    checkReady: name => runtime.checkReady(name, sceneVersion, sceneAssets.dictionaryGenerationId),
    partyView, questSelection,
    drawGacha: economyUI.drawFromScene,
    receiveRewards: () => rewardView.receive(),
    closeResult: continueTransition => rewardView.visible
      ? rewardView.close(continueTransition) : defeatView.close(continueTransition),
    retryQuest: continueTransition => defeatView.chooseRetry(continueTransition),
  });
  const {restoreQuest, verifyQuestResume, clearCandidate} = createQuestRecovery(runtime, {
    current: isCurrentRuntime, getHomeVisit, showQuestRecovery, showError, setStatus,
  });
  const prepareGameData = createGameDataPreparation(runtime, {
    dataRetry, dataStatus, current: isCurrentRuntime, verifyQuestResume,
    refreshQuestSelection: () => questSelection.refresh(runtime.gameAssets.questEntries,
      typeof prepareQuestBattle === "function", runtime.gameAssets.questCatalogRevision),
    refreshRewardItems: () => { rewardView.refreshItems(); void homeView.refresh(); },
    refreshOfflineEconomy, questPartyMessages, showError,
  });
  const rewardView = new QuestRewardView(document.querySelector("#offline-quest-reward"),
    id => runtime.gameAssets.offlineItemLabel(id), async () => {
      if (!getHomeVisit()) return returnHome();
      const restored = await restoreQuest();
      if (restored && activeRuntime === runtime) await prepareGameData(false);
      return ok(null);
    });
  const defeatView = new QuestDefeatView(document.querySelector("#offline-quest-defeat"), returnHome);
  const isEnteringDefeatRetry = installQuestResults(runtime, {
    enterQuestScene, questSceneTransition, defeatView, rewardView, runAdmission,
  });
  const disposeLocal = runtime.disposeLocalControllers;
  runtime.disposeLocalControllers = () => {
    questRecoveryUI.dispose();
    economyUI.dispose();
    homeView.dispose();
    rewardView.destroy();
    defeatView.destroy();
    partyView.close();
    questSelection.close();
    disposeLocal();
  };
  pendingDispose = runtime.disposeLocalControllers;
  const commitEconomyScene = view.onCommit;
  view.onCommit = name => {
    commitEconomyScene(name);
    economyUI.setScene(name);
    homeView.setScene(name);
  };
  installCommit(view, {
    partyView, questSelection,
    showQuestSelection: () => questSelection.show(runtime.gameAssets.questEntries,
      typeof prepareQuestBattle === "function", runtime.gameAssets.questCatalogRevision),
    clearCandidate, showQuestRecovery, rewardView, defeatView, isEnteringDefeatRetry,
    restoreQuest, verifyQuestResume,
  });
  questRecoveryUI.installActions({
    current: isCurrentRuntime, getHomeVisit,
    restoreQuest, checkGameDataRevision, prepareGameData, showError, repairResultScene,
    enterQuest:(...args) => runRepairableSceneAction(() => enterQuest(...args)),
  });
  const runRepairableSceneAction = installSceneRetry(view, {
    runtime, distribution: distribution.value, sceneVersion, sceneAssets, wasm,
    current: isCurrentRuntime, showError, showSceneError,
  });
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
  const entered = await runtime.transition("title", sceneVersion, sceneAssets.dictionaryGenerationId ?? 0);
  if (!entered.ok) return {...entered,
    startupCode: "TITLE_DISPLAY_FAILED",
    startupMessage: "タイトル画面を表示できませんでした。画面に必要な画像や音声がそろっているか確認してください。"};
  initialImportScene = null;
  if (updateCheck) {
    if (performance.now() < updateDeadline) startupTask(signal, "ダウンロードチェック中", 0, null);
    await updateCheck;
  }
  signal.throwIfAborted();
  runtime.server = new ServerRuntime(wasm, config);
  activeRuntime = runtime;
  localControllers.start();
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
  assetImportScreen.showSelection(choice);
}

function cancelAssetImport() {
  if (!importJob || importJob.controller.signal.aborted) return;
  importJob.controller.abort();
  importCancel.disabled = true;
  importResult.textContent = "安全に停止できるまでお待ちください…";
}

function reportSourceDeleteFailure(source, error) {
  importEntries.find(item => item.source === source).description += " " +
    userError("ASSET_IMPORT_SOURCE_DELETE_FAILED", "コピー済みです。元ファイルは削除できませんでした。", error);
}

async function initialTitleReadyAfterImport(signal) {
  const scene = initialImportScene;
  if (!scene?.allowAutomaticTitle || signal.aborted) return false;
  const checked = await boundary(() => checkSavedTitle(scene.readScene, rustCore(), recoveryAssets, signal));
  if (initialImportScene !== scene || signal.aborted) return false;
  const readiness = checked.ok ? checked.value : checked;
  if (readiness.ok) return true;
  showStartupRecovery({...readiness, setup:true, initialTitlePending:true}, {
    signal, startupPhase:"取り込み後のタイトル確認", retry, redownload, recoveryDescription, message,
    startupErrorContext, repairAssets, repairFilePicker, repairFolderPicker, repairFolderInput, repairZipPicker,
  });
  return false;
}

async function importRecoveryFiles(move = false, resume = null, stageOnly = false) {
  if (!recoveryAssets || importing || starting || !importChoice) return;
  const choice = importChoice;
  stageAssetSelection(null);
  importing = true;
  const job = {controller: new AbortController(), overwrite: "ask"};
  importJob = job;
  const signal = job.controller.signal;
  const restoreControls = disableImportControls([recoveryFiles, recoveryFilePicker, recoveryFolder, recoveryFolderInput,
    recoveryZip, recoveryZipInput, pendingList, retry, redownload, document.querySelector("#reload")]);
  assetImportBack.disabled = true;
  importDetails.hidden = true;
  importEntries = [];
  importProgress.hidden = importCancel.hidden = false;
  importCancel.disabled = false;
  importResult.hidden = false;
  let total = null;
  let discovered = 0;
  let processed = 0;
  let readCount = 0;
  let placedCount = 0;
  let previouslyProcessed = 0;
  let previouslyWaiting = 0;
  let previousIssues = false;
  let stopped;
  let blockedRecovery = false;
  let reader;
  let closeProgressScene;
  let openTitle = false;
  let resumedPlacement = false;
  let moveResult = "";
  const movedSources = createImportMove(move, signal, reportSourceDeleteFailure);
  const {message: progress, setTotal, setCompleted} = createImportProgress(importProgress, importResult, signal);
  const refreshProgress = () => setCompleted(readCount, placedCount);
  setTotal(null);
  try {
    if (move && (!choice.requestMove || await choice.requestMove() !== "granted"))
      throw Object.assign(new Error("The user did not grant access to remove external files"),
        {supportCode: "ASSET_IMPORT_MOVE_PERMISSION_REQUIRED"});
    progress("件数集計中…", true);
    const expected = await deletionGeneration();
    reader = await createAssetReader(signal);
    await withAssetImportJob(recoveryAssets, expected, signal, async (importFile, plan, preflight, place, _readyPlan, candidatePaths) => {
      const found = await choice.scan(signal, count => {
        discovered = count;
        progress(`件数集計中… ${count}件`);
      }, reader);
      signal.throwIfAborted();
      const onDirectResult = (source, outcome) => {
        importEntries.push(describeDirectImport(source, outcome));
        if (outcome.result === "new_saved") movedSources.record(source, {hash: outcome.sha256});
        if (isPlacedImportResult(outcome.result)) {
          readCount++;
          placedCount++;
        }
        processed++;
        refreshProgress();
      };
      const onStageResult = (source, outcome) => {
        importEntries.push(describeStagedImport(source, outcome));
        if (outcome.state === "ready") readCount++;
        processed++;
        refreshProgress();
      };
      if (resume) {
        progress("未読込みの素材を照合中…", true);
        const resumed = await resumeImportFiles({
          id: resume.id, attemptId: resume.attemptId, sourceKind: choice.kind ?? "file", label: choice.name, move,
          retryIds:resume.retryIds ?? null,
          sources: found, signal, plan, preflight, place,
          onResult: resume.placementMode === "stage_only" ? onStageResult : onDirectResult,
          onTotal(count, {ready, finished, read, placed}) {
            total = count;
            previouslyProcessed = resume.placementMode === "stage_only" ? ready + finished : finished;
            previouslyWaiting = ready;
            processed = previouslyProcessed;
            readCount = read;
            placedCount = placed;
            setTotal(count);
            refreshProgress();
          },
        });
        previousIssues = resumed.hasIssues;
        resumedPlacement = resume.placementMode !== "stage_only" && !resumed.hasIssues &&
          !resumed.ready && !resumed.remainingUnread;
        if (move) moveResult = await movedSources.remove(reader);
        return;
      }
      const candidates = await selectImportCandidates(found, (source, reason) =>
        importEntries.push({path: source.path, kind: "除外", description: excludedReasons[reason]}), signal);
      total = candidates.length;
      const totalBytes = candidates.reduce((sum, source) => sum + source.size, 0);
      setTotal(total);
      refreshProgress();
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
      const needed = initialImportScene
        ? await boundary(async () => missingInitialScenePaths(initialImportScene.readScene,
          await recoveryAssets.forLockedDictionary(), signal)) : null;
      signal.throwIfAborted();
      const saveOptions = {
        sourceKind: choice.kind ?? "file", label: choice.name, move,
        excludedCount: found.length - total, job, place, importFile, total,
        choosePendingAssignment, chooseImportOverwrite,
        onDirectStart: () => progress("OPFSへ直接保存中…", true),
        onDirectResult,
        onCandidateStart(source) {
          progress(`読み込み・検証中… ${processed} / ${total}（${Math.floor(processed * 100 / total)}%）\n${source.path}`);
          job.onSaving = () => progress(`OPFSへ保存中… ${processed} / ${total}\n${source.path}`);
        },
        onCandidateResult(source, result) {
          if (!result.ok) {
            const entry = describeImportFailure(source, result, "素材を保存できませんでした。");
            importEntries.push(entry);
            if (stopImportAfter(result)) {
              ({blockedRecovery, stopped} = describeImportStop(result, entry.description));
              return false;
            }
          } else {
            importEntries.push(describeSavedImport(source, result.value.status));
            if (["dictionary_matched", "replaced", "unchanged"].includes(result.value.status)) placedCount++;
            if (move) movedSources.record(source, result.value.receipt);
          }
          processed++;
          refreshProgress();
          return true;
        },
      };
      await runPlannedImportPhases(candidates, {
        needed:needed?.value, candidatePaths, signal,
        async run(sources, priority) {
          const {planned, failure} = await planImportCandidates(sources, {
            // Priority sources use the existing per-file journal; the remaining direct placements keep one batch job.
            plan, preflight:priority ? () => null : preflight, signal, progress,
            onFailure: (source, attempt) => importEntries.push(
              describeImportFailure(source, attempt, "素材を確認できませんでした。")),
            chooseGroup: (name, groups) => {
              importResult.textContent = "候補選択待ち…";
              return chooseImportGroup(name, groups, job);
            },
          });
          readCount += planned.filter(item => item.result.hash !== undefined).length;
          processed = importEntries.filter(item => item.kind !== "除外").length;
          refreshProgress();
          if (failure) {
            ({blockedRecovery, stopped} = describeImportStop(failure,
              importFailure(failure, "ASSET_IMPORT_FAILED", "素材を確認できませんでした。")));
            return false;
          }
          const skipped = await chooseConflictingSources(planned, signal,
            (path, choices) => chooseInputConflict(path, choices, job));
          return savePlannedImports(planned, {...saveOptions, skipped});
        },
        afterPriority:initialImportScene && (async () => {
          signal.throwIfAborted();
          const {readScene, index, version} = initialImportScene;
          const onError = (detail, code) => reportError(code ?? "INITIAL_PROGRESS_SCENE_UNAVAILABLE", {
            component:"startup", operation:"display_import_progress", detail,
          });
          const attempt = await boundary(async () => {
            const scene = await readScene("scene_downloading");
            signal.throwIfAborted();
            if (!scene.ok) return scene;
            return displayInitialProgressScene(rustCore(), {
              canvas:document.querySelector("#recovery-progress-scene"),
              index, version, sceneBytes:scene.value, onError, signal,
            });
          });
          signal.throwIfAborted();
          const preview = attempt.ok ? attempt.value : attempt;
          if (preview.ok) closeProgressScene = preview.value;
          else onError(preview.error, preview.code);
          return preview.missingPaths;
        }),
      });
      if (move && !stopped && !signal.aborted)
        moveResult = await movedSources.remove(reader);
      else if (move) moveResult = movedSources.retainedMessage();
    }, reader.hash);
    const placementComplete = resume ? resumedPlacement : !stageOnly && total > 0 && processed === total &&
      !importEntries.some(entry => entry.kind === "失敗");
    if (placementComplete && !stopped) openTitle = await initialTitleReadyAfterImport(signal);
  } catch (error) {
    ({blockedRecovery, stopped} = describeImportInterruption(error, signal.aborted, total, discovered));
  } finally {
    const previewClosed = await boundary(() => closeProgressScene?.());
    if (!previewClosed.ok) reportError("INITIAL_PROGRESS_SCENE_CLOSE_FAILED", {
      component:"startup", operation:"close_import_progress", exception:previewClosed.exception,
    });
    reader?.close();
    if (signal.aborted && !stopped) stopped = importPausedMessage;
    if (move && !moveResult) moveResult = movedSources.retainedMessage();
    importResult.textContent = [importSummary(importEntries, total, stopped,
      {previouslyProcessed, previouslyWaiting, previousIssues}), moveResult]
      .filter(Boolean).join("\n");
    assetImportScreen.showResults(importEntries, importDetails);
    importCancel.hidden = true;
    overwritePolicy.hidden = overwriteReset.hidden = true;
    importProgress.hidden = true;
    restoreControls();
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
  if (openTitle) await initialize(false);
}

async function showPendingAssets() {
  if (!recoveryAssets || starting || importing) return;
  return showPendingAssetsUI({
    getSource: () => recoveryAssets, pendingList, importResult, placeWaitingAssets, selectWaitingAssets,
    getImportChoice: () => importChoice, importRecoveryFiles, resolveRecoveryPendingAsset, discardWaitingAssets, retryImportSource,
  });
}

async function selectWaitingAssets(job, retry = false) {
  if (starting || importing) return;
  const selected = await selectReadyAssets(job, importDialog, importResult, retry);
  if (selected) await placeWaitingAssets(job, selected, retry);
}

async function retryImportSource(job) {
  if (starting || importing) return;
  if (!importChoice || (importChoice.kind ?? "file") !== job.sourceKind) {
    importResult.hidden = false;
    importResult.textContent = "取り込み元と同じ種類のファイル・フォルダー・ZIPを選択してください。";
    return;
  }
  const selected = await selectReadyAssets(job, importDialog, importResult, "source");
  if (selected) await importRecoveryFiles(job.move, {...job, retryIds:selected});
}

async function discardWaitingAssets(job) {
  if (!recoveryAssets || starting || importing) return;
  importing = true;
  const restoreControls = disableImportControls([assetImportBack, retry, redownload, pendingList]);
  let needsRecovery = false;
  try {
    const {plan, execute} = await previewWaitingAssetDiscard(job);
    const dialog = document.querySelector("#recovery-discard-ready");
    const bytes = plan.files.reduce((sum, file) => sum + BigInt(file.size), 0n);
    document.querySelector("#recovery-discard-ready-summary").textContent =
      `${job.label}の配置待ち ${plan.files.length} 件（${bytes.toLocaleString("ja-JP")} バイト）`;
    if (await importDialog(dialog) !== "discard") return;
    const result = await execute();
    needsRecovery = !result.complete;
    importResult.hidden = false;
    importResult.textContent = result.complete ? "配置待ちデータを破棄しました。"
      : "一部の破棄が未完了です。復旧を再試行してください。";
  } catch (error) {
    importResult.hidden = false;
    importResult.textContent = importFailure({code:error.supportCode, reason:error.reason, error},
      "ASSET_IMPORT_DISCARD_FAILED", "配置待ちデータを破棄できませんでした。");
  } finally {
    restoreControls();
    importing = false;
  }
  if (needsRecovery) {
    assetRecoveryControls.hidden = true;
    assetImportBack.disabled = true;
    recoveryRetryActions.hidden = false;
    retry.textContent = "復旧を再試行";
    redownload.hidden = true;
    return;
  }
  await showPendingAssets();
}

async function placeWaitingAssets(job, selectedIds = null, retry = false) {
  if (!recoveryAssets || starting || importing) return;
  importing = true;
  const controller = new AbortController();
  importJob = {controller};
  importCancel.disabled = false;
  importCancel.hidden = false;
  importResult.hidden = false;
  importResult.textContent = "配置待ちの素材を照合中…";
  const progress = createImportProgress(importProgress, importResult, controller.signal);
  progress.setTotal(null);
  let total = null;
  let openTitle = false;
  try {
    const placed = await placeReadyAssets(recoveryAssets, job, selectedIds, {
      signal: controller.signal, importResult, retry,
      onProgress(count, read, placed) {
        if (count !== total) {
          total = count;
          progress.setTotal(count);
        }
        progress.setCompleted(read, placed);
      },
      chooseGroup: (name, groups) => chooseImportGroup(name, groups, importJob),
      approveOverwrite: async (name, receipt) => await chooseImportOverwrite(name, receipt, 1, importJob) === "overwrite",
    });
    if (placed?.complete && placed.placed > 0) openTitle = await initialTitleReadyAfterImport(controller.signal);
  } finally {
    importProgress.hidden = true;
    importing = false;
    importJob = null;
    importCancel.hidden = true;
  }
  if (openTitle) await initialize(false);
  else await showPendingAssets();
}

async function resolveRecoveryPendingAsset(id, name) {
  if (!recoveryAssets || starting || importing) return;
  importing = true;
  let refresh = false;
  try {
    refresh = await reconcilePendingAsset(recoveryAssets, id, name, {chooseImportGroup, importResult});
  } finally {
    importing = false;
    if (refresh) await showPendingAssets();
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
installAssetImportInputs({
  recoveryFilePicker, recoveryFiles, recoveryFolder, recoveryFolderInput,
  recoveryZip, recoveryZipInput, importResult, stageAssetSelection,
});
assetImportScreen.installActions({
  importRecoveryFiles, stageAssetSelection, cancelAssetImport, importCancel,
});
function openSettingsAssetImport() {
  if (starting || importing || audioSettings?.busy || assetSettingsUI.busy || !recoveryAssets || !assetSettings.open ||
      activeRuntime?.active?.scene !== "title")
    return fail("現在はアセットの追加を開けません。");
  assetSettings.close();
  message.textContent = "アセットの追加";
  startupLoadingImage.hidden = true;
  document.querySelector("#startup").hidden = false;
  showAssetImport(true);
  return ok(null);
}
function showSettings() {
  if (starting || importing || assetSettings.open || activeRuntime?.loading ||
      activeRuntime?.active?.scene !== "title") return;
  activeView?.cancelPointer();
  assetSettings.showModal();
  void assetSettingsUI.load();
}
openSettings.addEventListener("click", showSettings);
document.querySelector("#settings-asset-add").addEventListener("click", openSettingsAssetImport);
document.querySelector("#settings-credits").addEventListener("click", () => document.querySelector("#credits").showModal());
assetSettings.addEventListener("cancel", event => event.preventDefault());
document.querySelector("#return-title").addEventListener("click", () => {
  if (starting || importing || audioSettings?.busy || assetSettingsUI.busy) return;
  assetSettings.close();
  void initialize();
});
document.querySelector("#settings-distribution-repair").addEventListener("click", () => {
  if (starting || importing || audioSettings?.busy || assetSettingsUI.busy) return;
  assetSettings.close();
  void initialize(true);
});
async function repairCurrentDictionary() {
  if (starting || importing || audioSettings?.busy || assetSettingsUI.busy || !assetSettings.open ||
      activeRuntime?.active?.scene !== "title") return;
  const status = document.querySelector("#dictionary-repair-status");
  starting = true;
  assetSettings.inert = true;
  status.textContent = "使用中の辞書を確認しています…";
  try {
    const attempt = await boundary(() => repairSavedDictionaryRelease({
      onProgress(task, done, total) { status.textContent = `${task} ${done}/${total}`; },
    }));
    const result = attempt.ok ? attempt.value : attempt;
    if (result?.ok) status.textContent = "使用中の辞書を確認し、再取得しました。";
    else if (!result) status.textContent = "固定世代が記録されていないため、使用中の辞書を再取得できません。";
    else {
      const explanation = result.error ?? "使用中の辞書を再取得できませんでした。";
      status.textContent = result.candidateDiagnostic === "candidate_files_verified"
        ? explanation + "「素材辞書を更新」から適用条件を確認できます。"
        : explanation;
      reportError("ASSET_DICTIONARY_REPAIR_FAILED", {
        component:"distribution", operation:"repair_dictionary_generation", exception:result.exception,
        detail:{path:result.path, diagnostic:result.diagnostic ?? result.reason, http_status:result.httpStatus,
          expected_dictionary_version:result.dictionaryVersion, actual_dictionary_version:result.candidateVersion,
          candidate_diagnostic:result.candidateDiagnostic, candidate_path:result.candidatePath},
      });
    }
  } finally {
    assetSettings.inert = false;
    starting = false;
  }
}
document.querySelector("#settings-dictionary-repair").addEventListener("click", repairCurrentDictionary);
async function applyDictionaryUpdate(release = null) {
  const manual = release === null;
  if (starting || applyingDictionary || importing || audioSettings?.busy || assetSettingsUI.busy || assetSettings.open !== manual ||
      activeRuntime?.active?.scene !== "title" || activeRuntime.loading) return;
  if (!manual) pendingDictionaryRelease = null;
  const runtime = activeRuntime;
  const status = document.querySelector("#dictionary-apply-status");
  let stopped = false;
  applyingDictionary = true;
  if (manual) assetSettings.inert = true;
  status.textContent = "素材辞書の更新を確認しています…";
  try {
    const attempt = await boundary(() => applyPublishedDictionary({
      manual, release,
      canApply:() => runtime === activeRuntime && runtime.active?.scene === "title" &&
        !runtime.loading && !starting && !importing && !audioSettings?.busy && !assetSettingsUI.busy && assetSettings.open === manual,
      stopRuntime() {
        stopped = true;
        starting = true;
        document.body.inert = true;
        stopActiveRuntime();
      },
      chooseRelocationGroup:chooseImportGroup,
      onProgress(task, done, total) { status.textContent = `${task} ${done}/${total}`; },
    }));
    const result = attempt.ok ? attempt.value : attempt;
    status.textContent = result.ok
      ? result.value.changed ? "素材辞書を更新しました。" : "適用できる新しい素材辞書はありません。"
      : result.error;
    if (!result.ok && result.kind !== "deferred")
      reportError("ASSET_DICTIONARY_UPDATE_FAILED", {
        component:"distribution", operation:"apply_dictionary_generation", exception:result.exception,
        detail:{path:result.path, diagnostic:result.diagnostic, http_status:result.httpStatus},
      });
  } finally {
    if (manual) assetSettings.inert = false;
    applyingDictionary = false;
    if (stopped) {
      document.body.inert = false;
      starting = false;
      await initialize();
    }
  }
}
document.querySelector("#settings-dictionary-update").addEventListener("click", () => void applyDictionaryUpdate());
assetImportBack.addEventListener("click", () => {
  if (importing) return;
  stageAssetSelection(null);
  document.querySelector("#startup").hidden = true;
  showSettings();
});
const assetSettingsUI = installAssetSettingsUI({
  allowAssetOverwrite, assetSettingsStatus,
  allowDictionaryUpdate: document.querySelector("#allow-dictionary-update"),
  operatorStatus: document.querySelector("#operator-dictionary-policy"),
});
overwriteReset.addEventListener("click", () => {
  if (!importJob) return;
  importJob.overwrite = "ask";
  updateOverwritePolicy(importJob);
});
pendingList.addEventListener("click", () => void showPendingAssets());
redownload.addEventListener("click", () => initialize(true));
document.querySelector("#reload").addEventListener("click", () => location.reload());
initialize();
