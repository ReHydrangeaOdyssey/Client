import {ServerRuntime} from "./api/server-runtime.js";
import {installAudioSettings} from "./audio/audio-settings.js";
import {installSceneRetry} from "./scene/scene-retry.js";
import {prepareSceneRuntime} from "./scene/scene-startup.js";
import {validateStaticSources} from "./data/data-validation.js";
import {boundary, fail, ok} from "./shared/io.js";
import {bootstrapRecoveryUrl} from "./shared/distribution-url.js";
import {prepareDistribution} from "./data/distribution.js";
import {installClientBuildUpdate, STARTUP_UPDATE_CHECK_TIMEOUT_MS} from "./data/client-build-update.js";
import {readActiveClientVersion, readSavedClientBuild, resolveStartupBuild, syncActiveBuildDictionary} from "./data/client-build-startup.js";
import {selectClientBuild, selectedClientBuild} from "./data/client-build-storage.js";
import {recoverBuildDictionary} from "./data/client-build-dictionary-journal.js";
import {recordInitialClientBuild} from "./data/client-build-initial.js";
import {reportError, setErrorLogClientIdentity} from "./shared/error-log.js";
import {GameAssets} from "./data/game-assets.js";
import {showMasterDiagnostics} from "./data/game-data-diagnostics.js";
import {checkGameplayEntry, checkOnlineFormationEntry, prepareStartupGameData} from "./data/startup-game-data.js";
import {createStartupProgress, showStartupDistributionStatus, showStartupRecovery,
  watchStartupPreparation} from "./data/startup-recovery-ui.js";
import {checkAndActivateGameDataRevision} from "./data/game-data-revision.js";
import {createGameDataStatus} from "./data/game-data-status.js";
import {createGameDataPreparation} from "./data/game-data-preparation.js";
import {prepareStartupDictionaries} from "./data/startup-dictionaries.js";
import {repairSavedDictionaryRelease} from "./data/dictionary-release.js";
import {applyPublishedDictionary} from "./data/dictionary-release-apply.js";
import {installAssetSettingsUI} from "./data/asset-settings-ui.js";
import {prepareStartupLocalAssets} from "./data/startup-local-assets.js";
import {offlineTransaction} from "./data/offline-store.js";
import {LocalDeletion} from "./data/local-deletion.js";
import {LocalDeletionUI} from "./data/local-deletion-ui.js";
import {installOfflineEconomyUI} from "./data/offline-economy-ui.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {QuestPartyView} from "./quest/quest-party-view.js";
import {createQuestRecovery} from "./quest/quest-recovery.js";
import {mountQuestRecoveryUI} from "./quest/quest-recovery-ui.js";
import {QuestRewardView} from "./quest/quest-reward-view.js";
import {installQuestResults} from "./quest/quest-results.js";
import {QuestDefeatView} from "./quest/quest-defeat-view.js";
import {QuestSelectionView} from "./quest/quest-selection-view.js";
import {QuestStartSettings} from "./quest/quest-start-settings.js";
import {installOfflineQuestEntry} from "./quest/offline-quest-entry.js";
import {questAdmissionLoading} from "./quest/quest-admission-loading.js";
import {decodeScene} from "./scene/scene-schema.js";
import {installOfflineHomeView} from "./quest/offline-home-view.js";
import {readQuestRecovery} from "./quest/quest-storage.js";
import {installQuestBattleScene} from "./quest/quest-battle-scene.js";
import {installLocalControllers} from "./quest/local-controllers.js";
import {createOfflineSceneVisit, installOfflineSceneActions} from "./quest/offline-scene-actions.js";
import {setRustCore} from "./shared/rust-core.js";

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
const recoveryDescription = document.querySelector("#recovery-description");
const openSettings = document.querySelector("#open-settings");
const assetSettings = document.querySelector("#asset-settings");
let audioSettings;
let questStartSettings;
let cacheClearUI;
const assetSettingsStatus = document.querySelector("#asset-settings-status");
const redownload = document.querySelector("#redownload");
let starting = false;
let applyingDictionary = false;
let pendingDictionaryRelease = null;
let activeView = null;
let activeAudio = null;
let activeRuntime = null;
let pendingDispose = null;
let recoveryAssets = null;
const initialAcquisition = location.hash === "#initial-preparation";
if (initialAcquisition) {
  const initialPreparationUrl = new URL(location.href);
  initialPreparationUrl.hash = "";
  history.replaceState(history.state, "", initialPreparationUrl);
}
let startupDownload = null;

export function currentRuntime() { return activeRuntime; }

const questPartyMessages = {
  QUEST_PARTY_NOT_CONFIGURED: "クエストの編成を保存してから開始してください。",
  QUEST_PARTY_CONFLICT: "編成が更新されました。編成を確認してから、もう一度開始してください。",
  QUEST_PARTY_SCHEMA_UNSUPPORTED: "保存したクエストの編成は、このバージョンでは使えない形式です。",
  QUEST_PARTY_MASTER_UNAVAILABLE: "保存した編成を確認するためのゲームデータがそろっていません。",
  QUEST_PARTY_INVALID: "保存したクエストの編成の内容を確認できませんでした。",
};

async function initialize(networkOnly = false) {
  if (starting) return;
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
  document.querySelector("#startup").hidden = false;
  if (startupLoadingImage) startupLoadingImage.hidden = false;
  recovery.hidden = true;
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
    });
    recovery.hidden = false;
  }
  starting = false;
  if (outcome.ok && pendingDictionaryRelease) void applyDictionaryUpdate(pendingDictionaryRelease);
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
  () => !starting && !applyingDictionary && !settingsBusy() && (!activeRuntime ||
    (!activeRuntime.loading && ["title", "home"].includes(activeRuntime.active?.scene) &&
      activeRuntime.server?.session.state.kind === "guest")),
  stopActiveRuntime,
  release => {
    pendingDictionaryRelease = release;
    void applyDictionaryUpdate(release);
  });

async function start(networkOnly, signal, updateDeadline) {
  // Returning from settings must stop the old Scene before storage or network reads yield.
  stopActiveRuntime();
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
  if (navigator.locks && navigator.storage?.getDirectory)
    questStartSettings ??= new QuestStartSettings(document.querySelector("#quest-start-settings"));
  await recoverBuildDictionary();
  const dictionaryPointer = await boundary(() => syncActiveBuildDictionary(versioned));
  if (!dictionaryPointer.ok) return {...dictionaryPointer,
    exception:dictionaryPointer.exception,
    startupCode:dictionaryPointer.code ?? "DICTIONARY_POINTER_SYNC_FAILED",
    startupMessage:"使用中の素材辞書の参照情報を確認できませんでした。",
    logContext:{stage:"sync_active_dictionary_pointer", path:"./assets/dict/active.json"},
  };
  const saved = versioned ?? await readSavedClientBuild(pageId).catch(() => null);
  let updateCheck = saved ? setActiveClientBuild(saved, updateDeadline) : null;
  const localRecovery = await prepareStartupLocalAssets();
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
  const savedDeletion = await boundary(() => offlineTransaction((_state, control) => ({answer:{control}})));
  if (!savedDeletion.ok || !savedDeletion.value.control.pending) {
    const prepared = await prepareStartupDictionaries({
      sceneAssets: recoveryAssets, source, metadata: distribution.value.gameAssetsMetadata,
      activeBuild:versioned, networkOnly, signal,
      onCancelable: () => { startupDownloadCancel.hidden = false; },
      onDownload: () => {
        message.textContent = "素材辞書を取得して検証しています…";
      },
      onProgress: (task, completed, total, bytes) => startupTask(signal, task, completed, total, bytes),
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
  if (!preparedGameData.ok) return preparedGameData;
  const initiallyPrepared = preparedGameData.value;
  const sceneSetup = await prepareSceneRuntime(wasm, distribution.value, {
    onAudio: audio => { activeAudio = audio; },
    onView: view => { activeView = view; },
  });
  if (!sceneSetup.ok) return sceneSetup;
  const {runtime, view, audio, sceneAssets, questSceneTransition, sceneErrors, showError, showSceneError} = sceneSetup.value;
  audioSettings ??= installAudioSettings(document.querySelector("#audio-settings"), assetSettings, () => activeAudio);
  await audioSettings.loadSaved(audio);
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
    current: isCurrentRuntime, validateDistributionSources, wasm, sceneAssets,
  });
  const sceneVersion = distribution.value.version;
  const enterQuestScene = (name, stage) => runtime.active?.scene === name ? ok(null)
    : runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, questSceneTransition, stage);
  const questLoadingStatus = document.querySelector("#quest-loading-status");
  const runAdmission = questAdmissionLoading({
    runtime, enterScene:enterQuestScene, authorization:questSceneTransition,
    captureIdentity() {
      const build = selectedClientBuild();
      const dictionary = sceneAssets.dictionaryGenerationId;
      const catalog = runtime.gameAssets.questCatalogRevision;
      return () => selectedClientBuild() === build && sceneAssets.dictionaryGenerationId === dictionary &&
        runtime.gameAssets.questCatalogRevision === catalog;
    },
    captureResources:signal => sceneAssets.trackAdmissionAssets(signal),
    firstFrameTime:loading => view.current?.scene === loading ? view.current.firstDrawAt : undefined,
    setStatus(message) {
      questLoadingStatus.textContent = message;
      questLoadingStatus.hidden = !message;
    },
    reportTimeout:failure => {
      if (failure.timeoutDetail.stage === "loading_scene_preparation") view.setLoading(true, false);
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
    }, () => runtime.gameAssets.characterChoices());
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
    startupCode: entered.code ?? "TITLE_DISPLAY_FAILED",
    startupMessage: "タイトル画面を表示できませんでした。画面に必要な画像や音声がそろっているか確認してください。"};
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

retry.addEventListener("click", () => initialize(false));
startupDownloadCancel.addEventListener("click", () => {
  if (!startupDownload || startupDownloadCancel.disabled) return;
  startupDownloadCancel.disabled = true;
  startupDownload.abort();
  message.textContent = "中止処理中…";
});
function showSettings() {
  const title = activeRuntime?.active?.scene === "title";
  if (starting || assetSettings.open || activeRuntime?.loading || (!title && recovery.hidden)) return;
  activeView?.cancelPointer();
  document.querySelector("#display-model-settings").hidden = !title;
  const questSettings = document.querySelector("#quest-start-settings");
  questSettings.hidden = !questStartSettings;
  questSettings.open = false;
  const audioForm = document.querySelector("#audio-settings");
  const canSaveAudio = window.isSecureContext && navigator.storage?.getDirectory && navigator.locks;
  audioForm.hidden = !title && !canSaveAudio;
  document.querySelector("#settings-dictionary-update").hidden = !title;
  document.querySelector("#settings-dictionary-repair").hidden = !title && !selectedClientBuild();
  document.querySelector("#settings-distribution-repair").disabled = !title && (redownload.hidden || redownload.disabled);
  if (questStartSettings && !cacheClearUI) {
    const deletion = new LocalDeletion(() => {
      activeRuntime?.questVoice?.stop();
      activeView?.assets.invalidateRuntimeAssets("local_cache_deleted");
      if (typeof BroadcastChannel !== "function") return;
      const channel = new BroadcastChannel("reorsg-local-deletion");
      channel.postMessage({changed:true});
      channel.close();
    });
    cacheClearUI = new LocalDeletionUI(deletion, {cacheOnly:true, onComplete:() => location.reload()});
  }
  if (cacheClearUI) cacheClearUI.button.hidden = !questStartSettings;
  assetSettings.showModal();
  if (!title && canSaveAudio) {
    audioSettings ??= installAudioSettings(audioForm, assetSettings, () => activeAudio);
    void audioSettings.loadSaved(null);
  }
  void assetSettingsUI.load();
}
openSettings.addEventListener("click", showSettings);
document.querySelector("#recovery-open-settings").addEventListener("click", showSettings);
document.querySelector("#settings-credits").addEventListener("click", () => document.querySelector("#credits").showModal());
assetSettings.addEventListener("cancel", event => event.preventDefault());
function settingsBusy() {
  return audioSettings?.busy || questStartSettings?.busy || cacheClearUI?.busy ||
    activeRuntime?.localSettingsBusy?.() || assetSettingsUI.busy;
}
document.querySelector("#return-title").addEventListener("click", () => {
  if (starting || settingsBusy()) return;
  assetSettings.close();
  void initialize();
});
document.querySelector("#settings-distribution-repair").addEventListener("click", () => {
  if (starting || settingsBusy()) return;
  assetSettings.close();
  void initialize(true);
});
async function repairCurrentDictionary() {
  if (starting || settingsBusy() || !assetSettings.open ||
      (activeRuntime?.active?.scene !== "title" && (recovery.hidden || !selectedClientBuild()))) return;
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
      const explanation = result.kind === "storage_full"
        ? "端末の空き容量を確保してから辞書の再取得をお試しください。"
        : result.error ?? "使用中の辞書を再取得できませんでした。";
      status.textContent = result.candidateDiagnostic === "candidate_files_verified"
        ? explanation + "「素材辞書を更新」から適用条件を確認できます。"
        : explanation;
      reportError("ASSET_DICTIONARY_REPAIR_FAILED", {
        component:"distribution", operation:"repair_dictionary_generation", exception:result.exception,
        detail:{...result.logContext, path:result.path, diagnostic:result.diagnostic ?? result.reason
          ?? (result.kind === "storage_full" ? "insufficient_storage" : undefined), http_status:result.httpStatus,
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
  if (starting || applyingDictionary || settingsBusy() || assetSettings.open !== manual ||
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
        !runtime.loading && !starting && !settingsBusy() && assetSettings.open === manual,
      stopRuntime() {
        stopped = true;
        starting = true;
        document.body.inert = true;
        stopActiveRuntime();
      },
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
const assetSettingsUI = installAssetSettingsUI({
  assetSettingsStatus,
  allowDictionaryUpdate: document.querySelector("#allow-dictionary-update"),
  operatorStatus: document.querySelector("#operator-dictionary-policy"),
});
redownload.addEventListener("click", () => initialize(true));
document.querySelector("#reload").addEventListener("click", () => location.reload());
initialize();
