import {ServerRuntime} from "./api/server-runtime.js";
import {AudioSystem} from "./audio/audio-system.js";
import {SceneRuntime} from "./scene/scene-runtime.js";
import {confirmCriticalSceneFiles, SceneView} from "./scene/scene-view.js";
import {SceneAssets} from "./scene/scene-assets.js";
import {WebGLRenderer} from "./graphics/webgl-renderer.js";
import {validateStaticSources} from "./data/data-validation.js";
import {assetPolicy, boundary, fail, ok} from "./shared/io.js";
import {storageError, userError} from "./shared/user-error.js";
import {activateStagedDistribution, checkDistributionRevision, prepareDistribution} from "./data/distribution.js";
import {GameAssets} from "./data/game-assets.js";
import {CHARACTER_FALLBACK} from "./data/asset-source.js";
import {activateDictionaryGeneration, prepareDictionaryFromRevision, prepareDictionaryGeneration, repairActiveDictionaryGeneration} from "./data/dictionary-staging.js";
import {assetPreferences, listPendingAssets, recoverAssetOperations, repairCommittedImportedAssets, resolvePendingAsset, saveAssetPreference,
  withAssetImportJob} from "./data/asset-operation-recovery.js";
import {countImportDirectory, selectedFiles} from "./data/asset-import-directory.js";
import {importCharacterNames} from "./data/character-name-import.js";
import {createAssetReader} from "./data/asset-import-worker-client.js";
import {generation as deletionGeneration, offlineTransaction} from "./data/offline-store.js";
import {checkOfflineDrawStorage, prepareOfflineEconomy, readOfflineDrawReceipt} from "./data/offline-economy.js";
import {QuestPartyStorage} from "./quest/quest-party-storage.js";
import {QuestPartyView} from "./quest/quest-party-view.js";
import {discardUnavailableCheckpoint, readQuestRecovery} from "./quest/quest-storage.js";
import {importDirectFiles, placeReadyImports, resumeImportFiles, stageImportFiles} from "./data/asset-import-controller.js";
import {listWaitingImportJobs, readReadyPlacement} from "./data/asset-import-records.js";
import {readZipEntries, streamZipEntry, withZipEntry} from "./data/asset-import-zip.js";
import {QuestRewardView} from "./quest/quest-reward-view.js";
import {QuestDefeatView} from "./quest/quest-defeat-view.js";
import {QuestSelectionView} from "./quest/quest-selection-view.js";
import {enterQuestSession, questBattleEntry} from "./quest/quest-entry.js";
import {QuestStartSettings, readQuestStartSettings} from "./quest/quest-start-settings.js";
import {QuestPresentation} from "./quest/quest-presentation.js";
import {QuestBattleHud} from "./quest/quest-battle-hud.js";
import {QuestFieldVisuals} from "./quest/quest-field-visuals.js";
import {presentNormalAction, presentNormalMotion} from "./quest/quest-normal-motion.js";
import {presentQuestSkill} from "./quest/quest-skill-motion.js";
import {startNormalEffect} from "./quest/quest-effect.js";
import {QuestBattleController} from "./quest/quest-battle-controller.js";
import {QuestVoiceController} from "./quest/quest-voice.js";
import {LocalDeletion} from "./data/local-deletion.js";
import {LocalDeletionUI} from "./data/local-deletion-ui.js";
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
  SCENE_DATA_INVALID: "画面のデータを利用できません。",
  PUBLISHED_SCENE_INVALID: "配布元の画面データに不正があります。配布元の修正が必要です。",
  SCENE_INDEX_INVALID: "画面の一覧を読み込めませんでした。ゲームデータを再ダウンロードしてください。",
  SCENE_REQUIRED_ASSET_UNAVAILABLE: "画面に必要な画像や音声を読み込めませんでした。",
};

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

function gameDataError(failure, fallbackCode, fallbackMessage) {
  const detail = {error: failure.error, path: failure.path, diagnostic: failure.diagnostic,
    blockers: failure.blockers};
  if (Object.hasOwn(sceneDataMessages, failure.code))
    return userError(failure.code, sceneDataMessages[failure.code], detail);
  if (failure.code === "CLIENT_DISTRIBUTION_MANIFEST_MISSING")
    return userError(failure.code, failure.startupMessage, detail);
  if (["MANAGED_ASSET_DESTINATION_CONFLICT", "MANAGED_ASSET_UPDATE_DEFERRED"].includes(failure.code))
    return userError(failure.code, failure.error, detail);
  if (failure.code === "MASTER_DUPLICATE_ID")
    return userError(failure.code,
      "マスターデータに重複IDがあります。同じ配布データを再ダウンロードしても解消しません。配布元の修正が必要です。");
  if (failure.code === "ASSET_DICTIONARY_REVISION_MISMATCH")
    return userError(failure.code, "修正版には異なる素材辞書が含まれています。現在の配布データを保持しました。", detail);
  if (failure.code === "ASSET_DICTIONARY_RELOCATION_REQUIRED") {
    const {validated_paths, candidate_paths, verified_original_name} = failure.diagnostic;
    const candidates = validated_paths ?? candidate_paths;
    const visibleCandidates = candidates.slice(0, 5);
    if (candidates.length > visibleCandidates.length)
      visibleCandidates.push(`ほか ${candidates.length - visibleCandidates.length} 件`);
    const source = verified_original_name ? `取込時のファイル名 ${verified_original_name}`
      : "保存済み素材と取込記録の一致を確認できませんでした。";
    return userError(failure.code, [failure.error, source, `現在の保存先 ${failure.path}`,
      "新しい辞書の候補", ...visibleCandidates].join("\n"), detail);
  }
  if (failure.kind === "invalid_published_data")
    return userError(failure.code, failure.error, detail);
  switch (failure.code === "GAME_DATA_MISSING" ? "missing" : failure.kind) {
    case "corrupt":
      return userError(failure.dataType === "quest" ? "QUEST_DATA_CORRUPT" : "GAME_DATA_CORRUPT",
        failure.error, detail);
    case "missing":
      return userError("GAME_DATA_MISSING", "必要なゲームデータがありません。再ダウンロードしてください。", detail);
    case "network":
      return userError("GAME_DATA_DOWNLOAD_FAILED", "ゲームデータをダウンロードできませんでした。通信環境を確認してください。", detail);
    case "storage_full":
      return userError("GAME_DATA_STORAGE_FULL", "端末の空き容量を確保してから再試行してください。", detail);
    case "unsupported":
      return userError("GAME_DATA_UNSUPPORTED", "このゲームデータの形式には対応していません。", detail);
    case "deferred":
      return userError("GAME_DATA_UPDATE_DEFERRED",
        "進行中のクエストか未確認の報酬があるため、ゲームデータの切り替えを保留しています。", detail);
    default:
      return storageError(failure, fallbackCode, fallbackMessage, detail);
  }
}

function showMasterDiagnostics(container, failure) {
  const groups = [...(failure?.masterDiagnostics ?? []), ...(failure?.invalidCsv ?? [])];
  container.hidden = groups.length === 0;
  container.textContent = "";
  if (container.hidden) return;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "マスターデータの診断詳細";
  const text = document.createElement("pre");
  const lines = (group, positions = group.positions) => group.code === "invalid_csv" ? [
    group.code + " " + group.master,
    group.path + " / SHA-256 " + group.sha256,
    group.reason,
  ].join("\n") : [
    group.code + " " + group.master + " ID " + group.id + "（" + group.count + "件）",
    group.path + " / SHA-256 " + group.sha256,
    positions.map(({line}) => line + "行目").join("、"),
  ].join("\n");
  const heading = [
    "GameAssets: " + failure.commitSha,
    "影響範囲：この配布集合の有効化と、対象マスターを必要とする機能",
    failure.previousActive ? "検証済みの旧データを利用できます。" : "このデータに依存する機能は利用できません。",
  ].join("\n");
  const previous = document.createElement("button");
  const next = document.createElement("button");
  const copy = document.createElement("button");
  previous.textContent = "前の診断";
  next.textContent = "次の診断";
  copy.textContent = "診断情報をコピー";
  let index = 0;
  let offset = 0;
  const pageSize = 100;
  const show = () => {
    const group = groups[index];
    const positions = group.positions?.slice(offset, offset + pageSize);
    const range = group.count > pageSize ? `（出現位置 ${offset + 1}～${offset + positions.length}）` : "";
    text.textContent = heading + "\n" + (index + 1) + "/" + groups.length + range + "\n" + lines(group, positions);
    previous.disabled = index === 0 && offset === 0;
    next.disabled = index === groups.length - 1 && offset + pageSize >= (group.count ?? 0);
  };
  previous.onclick = () => {
    if (offset > 0) offset -= pageSize;
    else offset = Math.floor(Math.max(0, (groups[--index].count ?? 0) - 1) / pageSize) * pageSize;
    show();
  };
  next.onclick = () => {
    if (offset + pageSize < (groups[index].count ?? 0)) offset += pageSize;
    else { index++; offset = 0; }
    show();
  };
  copy.onclick = async () => {
    const copied = await boundary(() => navigator.clipboard.writeText(
      heading + "\n\n" + groups.map(group => lines(group)).join("\n\n")));
    copy.textContent = copied.ok ? "診断情報をコピーしました" : "コピーできませんでした";
  };
  details.append(summary, text, previous, next, copy);
  container.append(details);
  show();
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
    const sceneAssets = config.local_asset_source === true
      ? new SceneAssets({localAssetSource: true})
      : recoveryAssets;
    const dictionaryAttempt = await boundary(() => prepareStartupDictionaries({
      sceneAssets, source, metadata: distribution.value.gameAssetsMetadata,
      allowSchemaOnly, networkOnly, signal,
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
  let initiallyPrepared = null;
  if (!pendingDeletion) {
    const fallback = await gameAssets.prepareCharacterFallback(
      distribution.value.files.find(entry => entry.path === CHARACTER_FALLBACK.slice(2)),
      {redownload: networkOnly, signal, onInitial() { startupDownloadCancel.hidden = false; }},
    );
    if (!fallback.ok) return {...fallback,
      startupCode: "CHARACTER_FALLBACK_LOAD_FAILED",
      startupMessage: "キャラクター表示に必要な代替画像を読み込めませんでした。"};
    signal.throwIfAborted();
    const firstGameData = source !== null &&
      (networkOnly || !startupDownloadCancel.hidden || await gameAssets.needsInitialGameData());
    if (firstGameData) startupDownloadCancel.hidden = false;
    initiallyPrepared = firstGameData
      ? await gameAssets.prepare({redownload:networkOnly, signal, onProgress: (task, completed, total, bytes) =>
        startupTask(signal, task, completed, total, bytes)})
      : null;
    signal.throwIfAborted();
    startupDownloadCancel.hidden = true;
    if (firstConnection) {
      if (initiallyPrepared?.ok === false) return {...initiallyPrepared, setup: true};
      return {ok: false, setup: true, publication: initiallyPrepared?.publication};
    }
    const title = await distribution.value.readScene("title");
    if (!title.ok) return {...title, startupCode: "SCENE_DATA_MISSING",
      startupMessage: "タイトルの画面データを確認できませんでした。"};
    const schema = JSON.parse(wasm.validate_scene(new TextDecoder().decode(title.value), "title"));
    if (!schema.ok) return {...schema, startupCode:"SCENE_DATA_INVALID", path:"./assets/scene/title.json",
      startupMessage:"タイトルの画面データに問題があります。"};
    const assets = config.local_asset_source === true ? new SceneAssets({localAssetSource:true}) : recoveryAssets;
    const checked = await confirmCriticalSceneFiles(schema.value, assets);
    if (!checked.ok) return {...checked, startupCode: checked.code,
      startupMessage: "タイトルに必要な素材を確認できませんでした。素材を追加して再試行してください。"};
  }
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
  const questSceneTransition = Symbol();
  view.canTransition = (name, authorization) => runtime.questBattle && !runtime.questBattle.completed
    && !(authorization === questSceneTransition && ["battle_quest", "result_quest"].includes(name))
    ? fail("クエストの戦闘中は画面を切り替えられません。") : ok(null);
  const {deletionUI}=installLocalControllers(runtime,view,audio,showError);
  pendingDispose=runtime.disposeLocalControllers;
  runtime.gameAssets = gameAssets;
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
  let pendingDrawReceipt = null;
  const refreshOfflineEconomy = (operationId = null) => {
    if (operationId !== null) {
      pendingDrawReceipt = operationId;
      if (economyRefresh) return economyRefresh.then(() => refreshOfflineEconomy());
    }
    if (economyRefresh) return economyRefresh;
    inventoryRetry.disabled = true;
    economyRefresh = (async () => {
      const initializeEconomy = runtime.gameAssets.hasPublishedCandidate
        ? () => runtime.gameAssets.initialEconomyState() : null;
      const receiptId = pendingDrawReceipt;
      const economy = receiptId === null ? await boundary(() => prepareOfflineEconomy(initializeEconomy))
        : await (async () => {
          const attempt = await boundary(() => readOfflineDrawReceipt(receiptId));
          const receipt = attempt.ok ? attempt.value : attempt;
          if ((receipt.ok || receipt.kind === "receipt_missing") && pendingDrawReceipt === receiptId)
            pendingDrawReceipt = null;
          return ok({latestDraw:receipt.ok ? receipt.value : null,
            recoveredDraw:receipt.ok ? receipt.value : null,
            inventory:receipt.ok ? ok(null) : receipt});
        })();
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
    runtime, drawResult, refreshOfflineEconomy, () => activeRuntime === runtime, () => checkGameDataRevision(),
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
  const checkGameDataRevision = async () => {
    const attempt = await boundary(() => checkDistributionRevision(distribution.value.gameDataIdentity));
    const revision = attempt.ok ? attempt.value : attempt;
    if (!revision.ok) return {...revision, userMessage:gameDataError(revision, "GAME_DATA_REVISION_CHECK_FAILED",
      "修正版を確認できませんでした。")};
    if (!revision.value.changed) return ok(null);
    const startup = await prepareDistribution({networkOnly:true, expectedRevision:revision.value.staticRevision,
      validateCandidate:validateDistributionSources});
    if (!startup.ok) return {...startup, userMessage:gameDataError(startup, "STATIC_REVISION_STAGE_FAILED",
      "修正版の起動データを準備できませんでした。")};
    const staged = await runtime.gameAssets.stageRevision({...revision.value, sharedAssets:startup.value.sharedAssets});
    if (!staged.ok) return {...staged, userMessage:gameDataError(staged, "GAME_DATA_REVISION_STAGE_FAILED",
      "修正版の配布データを準備できませんでした。")};
    const dictionaries = await boundary(() => prepareDictionaryFromRevision(staged.stagedRevision));
    if (!dictionaries.ok) return {...dictionaries, userMessage:gameDataError(dictionaries, "DICTIONARY_REVISION_STAGE_FAILED",
      "修正版の素材辞書を準備できませんでした。")};
    if (activeRuntime !== runtime) return fail("配布データの確認画面が更新されました。");
    const dictionaryCandidate = dictionaries.value && {
      generation:dictionaries.value,
      chooseRelocationGroup: (name, groups) => activeRuntime === runtime ? chooseImportGroup(name, groups) : null,
      confirmRelocation: ({sources, targets, overwrites, existing, evidence}) => {
        if (activeRuntime !== runtime) return false;
        const paths = targets.map(path => overwrites.includes(path)
          ? `${path}（上書き、現在の SHA-256 ${existing[path].sha256}）` : path);
        return window.confirm([`「${evidence.original_filename}」の保存先を変更して、修正版を適用しますか？`,
          `配置する素材の SHA-256 ${evidence.sha256}`, "現在の保存先", ...sources, "変更後の保存先", ...paths].join("\n"));
      },
      async validateTitle(bytes, record) {
        const schema = JSON.parse(wasm.validate_scene(new TextDecoder("utf-8", {fatal:true}).decode(bytes), "title"));
        if (!schema.ok) return schema;
        const assets = await sceneAssets.forDictionaryGeneration(record);
        return confirmCriticalSceneFiles(schema.value, assets);
      },
    };
    const activated = await activateStagedDistribution(startup.value.version, startup.value.clientBuildId, dictionaryCandidate);
    if (!activated.ok) return {...activated, userMessage:gameDataError(activated, "STATIC_REVISION_ACTIVATION_FAILED",
      "修正版を適用できませんでした。別のタブで Client を開いている場合は閉じてから再試行してください。")};
    location.reload();
    return ok(null);
  };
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
  runtime.registerQuestBattleScene = ({scene, layout, fallbackNode, allyOrientation, display, normal, skill}) => {
    if (!sceneIndex.scenes.some(entry => entry.scene_name === scene))
      return {...fail("クエストの戦闘 Scene が配布目録にありません。"), code:"QUEST_BATTLE_SCENE_UNLISTED"};
    if (!layout || typeof fallbackNode !== "function" ||
        !["left", "right"].includes(allyOrientation) || typeof display?.readiness !== "function" ||
        typeof display?.clear !== "function")
      return fail("クエストの戦闘画面を準備できません。");
    const adapter = {...display};
    adapter.retire = ids => runtime.presentQuestRetirement(ids);
    if (typeof adapter.waitForForeground !== "function")
      adapter.waitForForeground = runtime.waitForQuestForeground;
    if (!adapter.poorBoxes) {
      adapter.poorBoxes = async ids => {
        const battle = runtime.questBattle;
        for (const id of ids) {
          if (!battle || battle.signal.aborted || runtime.questBattle !== battle)
            return fail("Questの演出先が更新されました。");
          const presented = await runtime.presentQuestKnockout(id);
          if (!presented.ok) return presented;
        }
        return ok(null);
      };
    }
    if (!adapter.normal) {
      if (typeof normal?.options !== "function" || typeof normal.canContinue !== "function" ||
          (typeof normal.prepareEffect !== "function" && typeof normal.playEffect !== "function"))
        return fail("通常攻撃の演出設定がありません。");
      const prepareEffect = (attacker, motion, movement, targets, reaction) =>
        typeof normal.prepareEffect === "function"
          ? normal.prepareEffect(attacker, movement, targets, reaction)
          : runtime.prepareNormalAttackEffect(attacker, motion, movement,
            (resource, name, current) => normal.playEffect({resource, name, current, attacker, movement, targets, reaction}));
      adapter.normal = async (actor, plan, hit) => {
        const battle = runtime.questBattle;
        const shown = runtime.questFieldActor(actor.instance_id);
        if (!shown) return fail("通常攻撃の表示対象が見つかりません。");
        const attacker = {...shown, ...actor};
        const options = await normal.options(attacker, plan);
        if (!options.ok) return options;
        if (!battle || battle.signal.aborted || battle !== runtime.questBattle)
          return fail("Questの演出先が更新されました。");
        const motion = {...options.value, type:attacker.arms_type, trayType:actor.panel};
        return runtime.presentQuestNormalAction(attacker, plan, hit, motion, {
          prepareEffect: (movement, targets) => prepareEffect(attacker, motion, movement, targets),
          canContinue: phase => normal.canContinue(attacker, phase),
          prepareReaction: async (reactor, targets, reaction) => {
            const prepared = await normal.options(reactor, targets, reaction);
            if (!prepared.ok) return prepared;
            const options = {...prepared.value,type:reactor.arms_type,trayType:0};
            return ok({
              options,
              canContinue:phase => normal.canContinue(reactor, phase, reaction),
              prepareEffect:movement => prepareEffect(reactor, options, movement, targets, reaction),
            });
          },
          onConfirmedHits: normal.onConfirmedHits,
        });
      };
    }
    if (!adapter.skill) {
      if (typeof skill?.prepareEffect !== "function" || typeof skill?.finish !== "function")
        return fail("Skillの演出設定がありません。");
      adapter.skill = cast => {
        const battle = runtime.questBattle;
        return presentQuestSkill(cast, {
          prepareEffect: skill.prepareEffect,
          finish: skill.finish,
          scheduleHits: runtime.scheduleQuestSkillHits,
          current: () => battle && battle === runtime.questBattle && !battle.signal.aborted,
          waitForForeground: () => runtime.waitForQuestForeground(battle.signal),
        });
      };
    }
    return runtime.registerQuestBattleEntry(questBattleEntry({
      scene, display:adapter,
      enterScene: (name, authorization, stage) =>
        runtime.transition(name, sceneVersion, sceneAssets.dictionaryGenerationId, authorization, stage),
      currentScene: () => activeRuntime === runtime ? runtime.active : null,
      mount: (_id, wave) => runtime.prepareQuestFieldVisuals(wave, layout, fallbackNode, allyOrientation),
      stageField: (wave, target, current) =>
        runtime.stageQuestField(wave, target, current, layout, fallbackNode, allyOrientation, true),
      fieldReadiness: () => runtime.questPresentation.waveEndReadiness(),
    }));
  };
  const enterQuest = (acquire, visit, from = runtime.active, continueTransition) => enterQuestSession({
    acquire,
    continueTransition,
    preflight: async () => {
      const generation = sceneAssets.dictionaryGenerationId;
      for (const name of ["battle_quest", "result_quest"]) {
        const ready = await runtime.checkReady(name, sceneVersion, generation);
        if (!ready.ok) return {...ready, error: name + " — " + ready.error};
      }
      return ok(null);
    },
    prepare: prepareQuestBattle,
    attach: runtime.attachQuestBattle,
    current: () => activeRuntime === runtime,
    canEnter: () => activeRuntime === runtime && runtime.active === from && homeVisit === visit,
    activateClock: wave => {
      const layout = runtime.questPresentation.ensureWave(wave);
      return layout.ok ? runtime.gameAssets.activateQuestClock(wave) : layout;
    },
    detachClock: wave => runtime.gameAssets.detachQuestClock(wave),
  });
  runtime.startOfflineQuest = async (questId, continueTransition) => {
    if (partyView.editing) return {...fail("編成の編集中です。"), userMessage:"先に編成を保存するか、編成画面を閉じてください。"};
    const scene = runtime.active;
    const visit = homeVisit;
    const started = await enterQuest(canEnter => runtime.gameAssets.startQuestWave(questId, async () => {
      const snapshot = await runtime.questParty.snapshot();
      if (!snapshot.ok) return snapshot;
      const settings = await readQuestStartSettings();
      if (!canEnter()) return fail("クエストの開始操作が更新されました。");
      // Unix epoch microseconds = browser wall-clock milliseconds × 1000.
      return ok({...snapshot.value, settings, epochMicroseconds: BigInt(Date.now()) * 1000n});
    }), visit, scene, continueTransition);
    const sameScreen = runtime.active === scene && homeVisit === visit;
    const returned = started.sceneRestored && runtime.active?.scene === scene?.scene;
    if (!started.ok && activeRuntime === runtime && (sameScreen || returned || started.sceneRecoveryError)) {
      const message = Object.hasOwn(questPartyMessages, started.code) ? questPartyMessages[started.code]
        : started.dataType === "game_assets" || Object.hasOwn(sceneErrors, started.code) ||
          ["QUEST_START_REWARD_CAPACITY", "QUEST_DATA_MISSING", "QUEST_DATA_UNAVAILABLE",
            "QUEST_PUBLISHED_DATA_INVALID", "QUEST_BATTLE_SCENE_NOT_CONFIGURED"].includes(started.code)
          ? started.error : "クエストを開始できませんでした。";
      showError(started.sceneRecoveryError || started.questCleanupError
        ? {start:started.error, restore:started.sceneRecoveryError, cleanup:started.questCleanupError}
        : started.capacity ?? started.blockers ?? started.error,
        message, started.code ?? "QUEST_START_FAILED");
      return {...started, userMessage:message};
    }
    return started;
  };
  runtime.openOfflineQuestSelection = ({sceneOwnsTransition = false} = {}) => {
    if (activeRuntime !== runtime || (runtime.questBattle && !runtime.questBattle.completed))
      return fail("現在はクエストを選択できません。");
    if (sceneOwnsTransition) return {...ok(null), allowTransition:true};
    return enterQuestScene("quest_select");
  };
  runtime.registerOfflineQuestSelectionAction = (registry, action, handlers = new Map()) => {
    if (typeof action !== "string" || !action || !(handlers instanceof Map) || handlers.has(action))
      return Promise.resolve(fail("クエスト選択のActionを登録できません。"));
    const actions = new Map(handlers);
    actions.set(action, {kind:"button", execute:runtime.openOfflineQuestSelection});
    return runtime.loadBindings(registry, actions);
  };
  runtime.registerOfflineSceneActions = (registry, otherHandlers = new Map()) => {
    const actions = new Map(otherHandlers);
    const displayed = (scene, execute) => context => {
      if (activeRuntime !== runtime || runtime.active?.scene !== scene)
        return fail("画面が変更されました。");
      return execute(context);
    };
    const sameScene = execute => context => context.sceneOwnsTransition
      ? fail("この操作にはScene遷移を設定できません。") : execute();
    const navigate = name => async ({continueTransition}) => {
      if (!continueTransition) return enterQuestScene(name);
      const ready = await runtime.checkReady(name, sceneVersion, sceneAssets.dictionaryGenerationId);
      return ready.ok ? continueTransition(name) : ready;
    };
    const handlers = [
      ["start_game", "title", navigate("home")],
      ["open_asset_import", "title", openTitleAssetImport, true],
      ["open_quest_select", "home", navigate("quest_select")],
      ["open_quest_party", "quest_select", () => partyView.open(), true],
      ["save_quest_party", "quest_select", () => partyView.saveParty(), true],
      ["start_quest", "quest_select", ({continueTransition}) =>
        questSelection.startSelected(questId => runtime.startOfflineQuest(questId, continueTransition))],
      ["return_home", "quest_select", navigate("home")],
      ["receive_quest_rewards", "result_quest", () => rewardView.receive(), true],
      ["close_quest_result", "result_quest", ({continueTransition}) => rewardView.visible
        ? rewardView.close(continueTransition) : defeatView.close(continueTransition)],
      ["retry_quest", "result_quest", ({continueTransition}) => defeatView.chooseRetry(continueTransition)],
    ];
    for (const [action, scene, execute, staysOnScene] of handlers) {
      if (actions.has(action)) return Promise.resolve(fail("Actionが重複しています: " + action));
      actions.set(action, {kind:"button",scene,sameScene:staysOnScene,
        execute:displayed(scene, staysOnScene ? sameScene(execute) : execute)});
    }
    return runtime.loadBindings(registry, actions);
  };
  const verifyQuestResume = async () => {
    const candidate = resumeCandidate;
    if (!homeVisit || !candidate) return;
    const verified = await runtime.gameAssets.verifyQuestCheckpoint(candidate.value.checkpoint);
    if (activeRuntime !== runtime || resumeCandidate !== candidate) return;
    const dependencyFailure = verified.dataType === "game_assets" || verified.kind === "missing";
    showQuestRecovery(verified.ok ? {
      kind: candidate.value.kind === "defeat_confirmation" ? "defeat_verified" : "resume_verified",
      waveIndex: verified.value.wave_index, checkpointDigest: candidate.checkpointDigest,
    } : {
      ...verified, kind: ["unsupported", "missing"].includes(verified.kind) ? verified.kind : "corrupt",
      ...(dependencyFailure ? {kind: verified.kind === "invalid_published_data" ? verified.kind : "missing"} : {}),
      checkpointDigest: dependencyFailure || verified.kind === "unsupported" ? undefined : candidate.checkpointDigest,
    });
  };
  const showDataStatus = result => {
    if (activeRuntime !== runtime) return;
    const status = document.querySelector("#game-data-status");
    const failures = result.failures?.length ? result.failures : result.ok ? [] : [result];
    status.textContent = [...new Set(failures.map(failure =>
      gameDataError(failure, "GAME_DATA_LOAD_FAILED", "ゲームデータを読み込めませんでした。")))].join("\n");
    status.hidden = failures.length === 0;
    showMasterDiagnostics(document.querySelector("#game-data-master-diagnostics"), result);
    const checkRevision = result.kind === "invalid_published_data";
    dataRetry.textContent = checkRevision ? "修正版を確認" : "ゲームデータを再ダウンロード";
    dataRetry.hidden = failures.length === 0 || source === null;
    if (checkRevision) {
      const diagnostics = status.textContent;
      const check = async () => {
        if (dataRetry.disabled) return;
        dataRetry.disabled = true;
        const revision = await checkGameDataRevision();
        if (activeRuntime !== runtime || dataRetry.onclick !== check) return;
        status.textContent = [diagnostics, revision.userMessage].filter(Boolean).join("\n");
        dataRetry.disabled = false;
      };
      dataRetry.onclick = check;
    } else {
      dataRetry.onclick = () => prepareGameData(true);
    }
  };
  const prepareGameData = async (redownload, alreadyPrepared) => {
    dataRetry.disabled = true;
    try {
      const result = alreadyPrepared ?? await runtime.gameAssets.prepare({redownload, onProgress(task, completed, total) {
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
      }});
      showDataStatus(result);
      if (activeRuntime === runtime && (result.ok || result.publication))
        questSelection.refresh(runtime.gameAssets.questEntries, typeof prepareQuestBattle === "function");
      if (activeRuntime === runtime) await verifyQuestResume();
      if (activeRuntime === runtime && runtime.gameAssets.hasPublishedCandidate) {
        rewardView.refreshItems();
        await refreshOfflineEconomy();
        await drawControls.refresh();
      }
      if (activeRuntime !== runtime) return result;
      runtime.questPartyState = await runtime.questParty.read();
      if (!runtime.questPartyState.ok) {
        const {error, code} = runtime.questPartyState;
        if (Object.hasOwn(questPartyMessages, code)) showError(error, questPartyMessages[code], code);
        else showError(error, "保存したクエストの編成を読み込めませんでした。", "QUEST_PARTY_READ_FAILED");
      }
      return result;
    } catch (error) {
      const result = fail(error?.message ?? error);
      showDataStatus(result);
      return result;
    }
    finally {
      if (activeRuntime === runtime) {
        dataRetry.disabled = false;
        dataTask.hidden = dataProgress.hidden = dataProgressCount.hidden = true;
      }
    }
  };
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
  let enteringDefeatRetry = false;
  runtime.questResults = {
    async defeat(choices) {
      const entered = await enterQuestScene("result_quest");
      if (entered.ok) defeatView.show(choices);
      return entered;
    },
    async clear(reward) {
      const entered = await enterQuestScene("result_quest");
      if (entered.ok) rewardView.show(reward);
      return entered;
    },
    async retryScene(continueTransition, stage) {
      enteringDefeatRetry = true;
      try {
        if (runtime.active?.scene === "battle_quest") return ok(runtime.active);
        const entered = continueTransition
          ? await continueTransition("battle_quest", questSceneTransition, stage)
          : await enterQuestScene("battle_quest", stage);
        return entered.ok && entered.value && stage ? {...entered,fieldPrepared:true} : entered;
      }
      finally { enteringDefeatRetry = false; }
    },
    waveTransition: pending => {
      if (pending) runtime.cancelQuestInput();
      const status = document.querySelector("#quest-wave-status");
      status.textContent = pending ? "次の Wave を準備しています。" : "";
      status.hidden = !pending;
    },
    retiredWave: () => runtime.questVoice.retireWave(),
    stopWaveInput: () => runtime.cancelQuestInput(),
    heal: event => {
      const motion = runtime.questPresentation.confirmHeal(event);
      return motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
    },
    support: update => {
      const motion = runtime.questPresentation.confirmSupport(update);
      return motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
    },
    revive: update => runtime.presentQuestRevival(update),
    revivePending: update => runtime.deferQuestRevivalHp(update),
    statusRelease: (instance, released) => {
      const motion = runtime.questPresentation.confirmStatusRelease(instance, released);
      return motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
    },
    poison: hit => runtime.questPresentation.scheduleTurnPoison(hit),
    coverKnockout: instance => runtime.presentQuestKnockout(instance),
    wave: wave => {
      runtime.clearQuestFieldVisuals();
      return runtime.questPresentation.ensureWave(wave);
    },
  };
  const disposeLocal = runtime.disposeLocalControllers;
  runtime.disposeLocalControllers = () => {
    questRecoveryPanel.hidden = true;
    questRecoveryRetry.onclick = questRecoveryDelete.onclick = questResume.onclick = null;
    inventoryRetry.onclick = null;
    rewardView.destroy();
    defeatView.destroy();
    partyView.close();
    questSelection.close();
    disposeLocal();
  };
  pendingDispose = runtime.disposeLocalControllers;
  const restoreQuest = async () => {
    const visit = homeVisit;
    if (!visit) return false;
    const attempt = await boundary(readQuestRecovery);
    const recovery = attempt.ok ? attempt.value : attempt;
    if (activeRuntime !== runtime || homeVisit !== visit) return false;
    resumeCandidate = recovery.ok && ["resume_confirmation", "defeat_confirmation"].includes(recovery.value.kind) ? recovery : null;
    showQuestRecovery(resumeCandidate ? null : recovery);
    if (!recovery.ok) {
      if (recovery.code !== "QUEST_CHECKPOINT_RECOVERY_REQUIRED" && recovery.kind !== "checkpoint_cleanup_pending" &&
          !["corrupt", "unsupported"].includes(recovery.kind))
        showError(recovery.error, "クエストの続きから再開できませんでした。", "QUEST_RESUME_FAILED");
      return false;
    }
    if (recovery.value.kind !== "reward") return true;
    const entered = await runtime.questResults.clear(recovery.value.result);
    if (!entered.ok && activeRuntime === runtime && homeVisit === visit) {
      showQuestRecovery({...entered, kind:"reward_scene_pending"});
      questRecoveryStatus.textContent = userError("QUEST_REWARD_SCENE_FAILED",
        "クエスト報酬の画面を開けませんでした。", entered.error);
    }
    return false;
  };
  const commitLocalScene = view.onCommit;
  view.onCommit = name => {
    commitLocalScene(name);
    partyView.close();
    questSelection.close();
    homeVisit = name === "home" ? Symbol() : null;
    if (name === "quest_select")
      questSelection.show(runtime.gameAssets.questEntries, typeof prepareQuestBattle === "function");
    resumeCandidate = null;
    showQuestRecovery(null);
    rewardView.show(null);
    if (enteringDefeatRetry) defeatView.panel.hidden = true;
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
  itemBalances.hidden = false;
  drawControls.panel.hidden = false;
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

function installOfflineDrawControls(runtime, resultPanel, refreshEconomy, current, checkRevision) {
  const panel = document.querySelector("#offline-draw");
  const status = panel.querySelector("[role=status]");
  const buttons = [...panel.querySelectorAll("button[data-kind]")];
  const check = panel.querySelector("#offline-draw-check-revision");
  let busy = false;
  let checking = false;
  let revision = 0;
  panel.hidden = true;
  panel.open = false;

  async function refresh() {
    const request = ++revision;
    for (const button of buttons) button.disabled = true;
    check.disabled = busy || checking;
    if (!current() || !panel.open || busy || checking) return;
    const tables = new Map(["rare", "normal"].map(kind => [kind, runtime.gameAssets.gachaReady(kind, 0)]));
    const storage = [...tables.values()].some(table => table.ok)
      ? await boundary(checkOfflineDrawStorage)
      : fail("検証済みの抽選データがありません。");
    if (!current() || revision !== request) return;
    const unavailable = [...tables].filter(([, table]) => !table.ok);
    const invalid = unavailable.filter(([, table]) => table.kind === "invalid_published_data");
    check.hidden = invalid.length === 0;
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
    for (const [kind, table] of invalid) {
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      status.textContent += `\n${currency}：${table.error}`;
    }
    for (const button of buttons) button.disabled = !storage.ok || !tables.get(button.dataset.kind).ok;
  }

  panel.ontoggle = refresh;
  check.onclick = async () => {
    if (!current() || !panel.open || busy || checking || check.hidden) return;
    checking = true;
    await refresh();
    const outcome = await boundary(checkRevision);
    checking = false;
    await refresh();
    if (!current() || !panel.open) return;
    const detail = outcome.ok ? outcome.value.userMessage : "修正版を確認できませんでした。";
    if (detail) status.textContent += `\n${detail}`;
  };
  for (const button of buttons) button.onclick = async () => {
    if (!current() || busy || button.disabled) return;
    busy = true;
    let result;
    try {
      await refresh();
      const kind = button.dataset.kind;
      const draws = Number(button.dataset.draws);
      const quoted = await runtime.gameAssets.quoteDraw(kind, 0, draws);
      if (!current() || !panel.open) return;
      if (!quoted.ok) { result = quoted; return; }
      const {cost, balance, free_slots} = quoted.value.capacity;
      const currency = kind === "rare" ? "聖王石" : "騎士ポイント";
      if (!window.confirm(`${draws}連ガチャ\n消費：${currency} ${cost}\n現在の残高：${balance}\n所持枠の空き：${free_slots}`)) return;
      result = await runtime.gameAssets.saveDraw(kind, 0, draws, quoted.value);
      if (!current()) return;
      await refreshEconomy(result.kind === "recovery_required" ? result.operationId ?? null : null);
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
          GACHA_QUOTE_CHANGED: "残高または所持枠が変わりました。もう一度内容を確認してください。",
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

function stageAssetSelection(choice) {
  importChoice = choice;
  importSource.hidden = importStartActions.hidden = choice === null;
  importSource.textContent = choice ? `選択：${choice.name}` : "";
  importMove.hidden = !choice?.requestMove;
}

function renderImportPage() {
  const pageSize = 25;
  const start = importPage * pageSize;
  const lines = importEntries.slice(start, start + pageSize);
  document.querySelector("#recovery-import-detail-list").textContent = lines
    .map(({path, description}) => `${path}：${description}`).join("\n");
  document.querySelector("#recovery-import-prev").disabled = importPage === 0;
  document.querySelector("#recovery-import-next").disabled = start + pageSize >= importEntries.length;
}

const importOutcomes = {
  dictionary_matched: ["新規", "保存しました。表示や再生はまだ確認できていません。"],
  replaced: ["上書き", "既存の素材を上書きしました。"],
  unchanged: ["同一内容", "同じ内容がすでに保存されています。"],
  unmatched_saved: ["保留", "保留に保存しました。"],
  skipped: ["スキップ", "保存を見送りました。"],
  override_disabled: ["スキップ", "素材の上書きが設定で許可されていません。"],
};
const excludedReasons = {
  empty_file: "空のファイルです。",
  unsupported_extension: "対象外の形式です。",
  invalid_name: "ファイル名に使用できない文字が含まれています。",
};

function importSummary(results, total, stopped) {
  const counts = new Map();
  for (const result of results) counts.set(result.kind, (counts.get(result.kind) ?? 0) + 1);
  const excluded = counts.get("除外") ?? 0;
  const finished = results.length - excluded;
  const parts = ["新規", "上書き", "同一内容", "保留", "スキップ", "失敗", "除外"]
    .map(kind => `${kind} ${counts.get(kind) ?? 0}件`);
  parts.push(total === null ? "未処理総数未確定" : `未処理 ${total - finished}件`);
  return [stopped ?? (total === 0 ? "取り込み対象のファイルがありません。"
    : ["保留", "スキップ", "失敗", "除外"].some(kind => counts.has(kind))
      ? "確認が必要な項目があります" : "取り込み完了"), parts.join(" ／ ")].join("\n");
}

function updateOverwritePolicy(job) {
  overwritePolicy.hidden = overwriteReset.hidden = job.overwrite === "ask";
  overwritePolicy.textContent = job.overwrite === "overwrite"
    ? "残りの対象は確認済みの条件で上書きします。" : "残りの上書き対象はスキップします。";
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

async function planImportCandidates(candidates, plan, preflight, job, progress) {
  const signal = job.controller.signal;
  const planned = [];
  const names = new Map();
  for (const {name} of candidates) {
    const key = name.toLowerCase();
    names.set(key, (names.get(key) ?? 0) + 1);
  }
  for (const source of candidates) {
    signal.throwIfAborted();
    progress(`取込計画の確認中…\n${source.path}`);
    const attempt = await boundary(async () => {
      const match = names.get(source.name.toLowerCase()) === 1 ? await preflight(source.name, source.size) : null;
      return match ?? source.useFile(file => plan(file));
    });
    if (!attempt.ok) {
      if (attempt.code !== "ASSET_IMPORT_RECOVERY_REQUIRED") signal.throwIfAborted();
      importEntries.push({path: source.path, kind: "失敗",
        description: importFailure(attempt, "ASSET_IMPORT_FAILED", "素材を確認できませんでした。")});
      if (stopImportAfter(attempt))
        return {planned, failure: attempt};
      continue;
    }
    signal.throwIfAborted();
    let result = attempt.value;
    if (result.status === "selection_required") {
      importResult.textContent = "候補選択待ち…";
      const group = await chooseImportGroup(source.name, result.groups, job);
      signal.throwIfAborted();
      if (group !== null)
        result = {...result, status: "matched", group, paths: result.groups[group]};
    }
    planned.push({source, result});
  }
  return {planned};
}

function stopImportAfter(failure) {
  return failure.kind === "storage_full" ||
    ["ASSET_IMPORT_DICTIONARY_CHANGED", "ASSET_IMPORT_SOURCE_UNAVAILABLE", "ASSET_IMPORT_WORKER_STOPPED",
      "ASSET_IMPORT_RECOVERY_REQUIRED"].includes(failure.code);
}

async function chooseConflictingSources(planned, job) {
  const placements = new Map();
  for (const item of planned) {
    for (const path of item.result.paths ?? []) {
      if (!placements.has(path)) placements.set(path, []);
      placements.get(path).push(item);
    }
  }
  const skipped = new Set();
  for (const [path, items] of placements) {
    job.controller.signal.throwIfAborted();
    const conflicts = items.filter(item => !skipped.has(item));
    if (new Set(conflicts.map(item => item.result.hash)).size < 2) continue;
    const selected = await chooseInputConflict(path, conflicts.map(item => ({
      path: `${item.source.path} → ${item.result.paths.join("、")}`,
      item,
    })), job);
    job.controller.signal.throwIfAborted();
    const approvedHash = selected?.item.result.hash;
    for (const item of conflicts) if (item.result.hash !== approvedHash) skipped.add(item);
  }
  return skipped;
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
      const {planned, failure} = await planImportCandidates(candidates, plan, preflight, job, progress);
      processed = importEntries.filter(item => item.kind !== "除外").length;
      if (failure) {
        blockedRecovery = failure.code === "ASSET_IMPORT_RECOVERY_REQUIRED";
        stopped = importFailure(failure, "ASSET_IMPORT_FAILED", "素材を確認できませんでした。");
        return;
      }
      const skipped = await chooseConflictingSources(planned, job);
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
    renderImportPage();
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

async function importDialog(dialog, job) {
  dialog.returnValue = "";
  const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
  dialog.showModal();
  await closed;
  if (dialog.returnValue === "cancel_job" && job) cancelAssetImport();
  return dialog.returnValue;
}

async function choosePendingAssignment(name, match, job) {
  const dialog = document.querySelector("#recovery-import-pending");
  const category = document.querySelector("#recovery-pending-category");
  const target = document.querySelector("#recovery-pending-target");
  const label = document.querySelector("#recovery-pending-target-label");
  document.querySelector("#recovery-pending-file").textContent = name;
  const title = document.querySelector("#recovery-pending-title");
  const reason = document.querySelector("#recovery-pending-reason");
  if (match.generationId === null) {
    title.textContent = "素材辞書の準備が必要です";
    reason.textContent = userError("ASSET_IMPORT_DICTIONARY_NOT_READY",
      "端末に有効な素材辞書がありません。素材は保留に保存でき、配布データを再ダウンロードした後に照合できます。");
  } else if (match.status === "selection_required") {
    title.textContent = "保存先を選ばなかった素材を保留";
    reason.textContent = "保存先を決めるまで、この素材はゲームで使われません。";
  } else {
    title.textContent = "辞書にない素材を保留";
    reason.textContent = userError("ASSET_IMPORT_NAME_UNLISTED",
      "端末の素材辞書（世代 " + match.generationId + "）に、このファイル名がありません。");
  }
  category.value = "";
  target.value = "";
  const showTarget = () => {
    const character = category.value.includes("Character");
    label.hidden = target.disabled = !character;
    target.required = character;
  };
  category.onchange = showTarget;
  showTarget();
  const dialogResult = await importDialog(dialog, job);
  return dialogResult === "save"
    ? {category: category.value, targetId: target.disabled ? null : target.valueAsNumber}
    : null;
}

async function chooseImportGroup(name, groups, job) {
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
  const result = await importDialog(dialog, job);
  return result === "apply" && Object.hasOwn(groups, select.value) ? select.value : null;
}

async function chooseImportOverwrite(name, receipt, count, job) {
  importResult.textContent = "上書き確認待ち…";
  const dialog = document.querySelector("#recovery-import-overwrite");
  document.querySelector("#recovery-overwrite-file").textContent = name;
  document.querySelector("#recovery-overwrite-paths").textContent = receipt.paths.join("\n");
  document.querySelector("#recovery-overwrite-fingerprints").textContent = [
    `新しい素材：${receipt.size} バイト\nSHA-256：${receipt.hash}`,
    ...receipt.previous.filter(([, hash]) => hash !== null).map(([path, hash, size]) =>
      `${path}：${size} バイト\nSHA-256：${hash}`),
  ].join("\n\n");
  const repeatLabel = document.querySelector("#recovery-overwrite-repeat");
  const repeat = repeatLabel.querySelector("input");
  repeatLabel.hidden = count < 2;
  repeat.checked = false;
  const result = await importDialog(dialog, job);
  const decision = result === "overwrite" ? "overwrite" : "skip";
  if (count > 1 && repeat.checked && ["overwrite", "skip"].includes(result)) {
    job.overwrite = decision;
    updateOverwritePolicy(job);
  }
  return decision;
}

async function chooseInputConflict(name, group, job) {
  importResult.textContent = "候補選択待ち…";
  const dialog = document.querySelector("#recovery-import-conflict");
  document.querySelector("#recovery-conflict-file").textContent = name;
  const select = document.querySelector("#recovery-conflict-choice");
  select.replaceChildren(new Option("取り込むファイルを選択", ""),
    ...group.map((file, index) => new Option(file.path, String(index))));
  const result = await importDialog(dialog, job);
  return result === "apply" ? group[Number(select.value)] : null;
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

async function prepareStartupDictionaries({
  sceneAssets, source, metadata, allowSchemaOnly, networkOnly, signal,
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
  if (source === null) return {...fail("素材辞書の配信元が設定されていません。"),
    code: "ASSET_DISTRIBUTION_UNCONFIGURED"};
  if (!networkOnly) startupDownloadCancel.hidden = false;
  signal.throwIfAborted();
  dictionaryUnverified.hidden = false;
  message.textContent = "素材辞書を取得して検証しています…";
  let options = {validationLevel: "schema_only"};
  if (!allowSchemaOnly && (await assetPreferences()).verify_asset_dictionary_sha256 !== false) {
    if (!metadata.dictionaryDigests)
      return {...fail("素材辞書の検証情報が見つかりません。"), code:"ASSET_DICTIONARY_DIGESTS_MISSING"};
    options = {
      validationLevel: "digest_verified",
      digestListText: new TextDecoder("utf-8", {fatal:true}).decode(metadata.dictionaryDigests),
    };
    const manifest = metadata.manifest && JSON.parse(rustCore().validate_game_assets_manifest(
      new TextDecoder("utf-8", {fatal:true}).decode(metadata.manifest)));
    const digests = assetPolicy("dictionaryDigests", options.digestListText);
    const entries = manifest?.value?.files.filter(entry => entry.kind === "asset_dictionary") ?? [];
    if (!manifest?.ok || !digests.ok || entries.length !== Object.keys(digests.value).length ||
        entries.some(entry => digests.value[entry.path.split("/")[3]] !== entry.sha256))
      return {...fail("素材辞書の検証情報が一致しません。"), code:"ASSET_DICTIONARY_DIGESTS_MISMATCH"};
  }
  const generation = await prepareDictionaryGeneration({...options, signal,
    onProgress: (task, completed, total) => startupTask(signal, task, completed, total)});
  const activated = await activateDictionaryGeneration(generation, {
    commitSha: source.commit_sha,
    releaseTag: source.release_tag,
    baseActiveRevision: null,
  });
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("reorsg-dictionary");
    channel.postMessage({generation_id: activated.generation_id});
    channel.close();
  }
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
    runtime.gameAssets.setQuestForeground(value);
    runtime.questPresentation.setForeground(value);
    if (!value) {
      questHud.cancelGestures();
      runtime.questVoice.setForeground(false);
    }
    try{await audio.setForeground(value);}catch(error){showError(error,"音声を再生できませんでした。","AUDIO_PLAYBACK_FAILED");}
    if(serial===foregroundSerial)runtime.questVoice.setForeground(value);
  };
  let pagePresent = true;
  document.addEventListener("visibilitychange", () => foreground(pagePresent && !document.hidden),{signal:lifecycle.signal});
  window.addEventListener("pagehide", () => {
    pagePresent = false;
    foreground(false);
  },{signal:lifecycle.signal});
  window.addEventListener("pageshow", () => {
    pagePresent = true;
    foreground(!document.hidden);
  },{signal:lifecycle.signal});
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
  let presentationSpeed = 1;
  let failedBattle = null;
  const questInputAvailable = () => runtime.gameAssets.questForeground &&
    runtime.questBattle?.acceptsInput && runtime.questBattle !== failedBattle;
  const renderQuestHud = now => {
    const speed = questHud.render(runtime.gameAssets.activeQuestBattleHud(), questInputAvailable());
    if (speed === presentationSpeed) return;
    const changed = runtime.questPresentation.changeSpeed(now, speed);
    if (!changed.ok) throw new Error(changed.error);
    presentationSpeed = speed;
  };
  runtime.attachQuestBattle = (session, display) => {
    const controller = new QuestBattleController(runtime.gameAssets, session, display, runtime.questResults);
    disposeQuestBattle();
    waveRetry.hidden = true;
    runtime.questBattle = controller;
    return controller;
  };
  runtime.presentQuestField = (scene, actors, layout, localNodes) =>
    runtime.questPresentation.renderField(view, scene, actors, layout, localNodes);
  let questField = null;
  runtime.questFieldActor = instance => questField?.actor(instance);
  runtime.prepareNormalAttackEffect = async (actor, motion, movement, start) => {
    const field = questField;
    const battle = runtime.questBattle;
    const current = () => Boolean(field && questField === field && battle && runtime.questBattle === battle &&
      !battle.signal.aborted && runtime.questPresentation.movementCurrent(movement));
    if (!current()) return fail("Questの演出先が更新されました。");
    const selection = runtime.gameAssets.questAttackEffect(field.questId, actor.id, actor.ally, {
      hasTarget:false,bossType:motion.bossType,trayType:motion.trayType,side:actor.ally ? "RIGHT" : "LEFT",
    });
    const prepared = await startNormalEffect({selection,current,start,load:name => view.assets.attackEffect(name)});
    return prepared.ok ? ok({type:motion.type,...prepared.value}) : prepared;
  };
  let fieldRequest = 0;
  let questDamage = null;
  runtime.bindQuestDamagePresentation = handler => {
    if (!view.current || typeof handler !== "function") return fail("Questの被弾表示先が見つかりません。");
    const binding = {scene:view.current, handler};
    questDamage = binding;
    return ok(() => {
      if (questDamage === binding) questDamage = null;
    });
  };
  const disposeQuestField = () => {
    fieldRequest++;
    questField?.destroy();
    questField = null;
  };
  runtime.clearQuestFieldVisuals = disposeQuestField;
  runtime.presentQuestRetirement = ids => questField
    ? questField.retire(ids, runtime.questBattle?.signal) : Promise.resolve(ok(null));
  runtime.playQuestMovement = movement => questField
    ? questField.playMovement(movement) : Promise.resolve(fail("Questの描画先が見つかりません。"));
  runtime.presentQuestDamage = record => {
    if (!questField) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return questField.presentDamage(record);
  };
  runtime.presentQuestKnockout = instance => {
    if (!questField) return fail("Questの描画先が見つかりません。");
    const motion = runtime.questPresentation.confirmKnockout(instance);
    return motion.ok && motion.value ? questField.playMovement(motion.value) : motion;
  };
  runtime.presentQuestRevival = update => questField
    ? questField.presentRevival(update) : fail("Questの描画先が見つかりません。");
  const nextQuestFrame = signal => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let pending;
    const cancel = () => {
      cancelAnimationFrame(pending);
      reject(signal.reason);
    };
    const check = () => {
      if (!runtime.gameAssets.questForeground) {
        pending = requestAnimationFrame(check);
        return;
      }
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    signal.addEventListener("abort", cancel, {once:true});
    pending = requestAnimationFrame(check);
  });
  runtime.waitForQuestForeground = async signal => {
    signal.throwIfAborted();
    while (!runtime.gameAssets.questForeground) await nextQuestFrame(signal);
  };
  runtime.presentQuestNormalMotion = (actor, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalMotion(runtime.questPresentation, questField, actor, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.presentQuestNormalAction = (actor, plan, applyHit, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalAction(runtime.questPresentation, questField, actor, plan, applyHit, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.scheduleQuestSkillHits = (skill, movements) => {
    if (!questField || !runtime.questBattle || runtime.questBattle.signal.aborted)
      return fail("Questの演出先が見つかりません。");
    return runtime.questPresentation.scheduleSkillHits(skill.hits, movements);
  };
  runtime.prepareQuestFieldVisuals = async (wave, layout, fallbackNode, allyOrientation) => {
    const scene = view.current;
    if (!scene) return fail("Questの描画先が見つかりません。");
    const request = ++fieldRequest;
    const current = () => view.current === scene && request === fieldRequest;
    const prepared = await runtime.stageQuestField(wave, scene, current, layout, fallbackNode, allyOrientation);
    if (!prepared.ok) return prepared;
    let published = false;
    try {
      if (!current()) return fail("Questの描画先が更新されました。");
      const drawn = view.setQuestField(scene, layout.layer, prepared.value.nodes);
      if (!drawn.ok) return drawn;
      prepared.value.publish();
      published = true;
      return ok(null);
    } finally {
      if (!published) prepared.value.dispose();
    }
  };
  runtime.stageQuestField = async (wave, target, current, layout, fallbackNode, allyOrientation, sceneEntry = false) => {
    if (!Number.isSafeInteger(layout.layer) || layout.layer < 0)
      return fail("Questの描画レイヤーが不正です。");
    const presentation = new QuestPresentation();
    const field = new QuestFieldVisuals(view, target, presentation, runtime.gameAssets,
      layout, fallbackNode, allyOrientation);
    const dispose = () => {
      try { field.destroy(); }
      finally { presentation.dispose(); }
    };
    let ready = false;
    try {
      const prepared = await field.prepare(wave.quest_id(), wave, current);
      if (!prepared.ok) return prepared;
      const nodes = field.initialNodes();
      if (!nodes.ok) return nodes;
      if (sceneEntry) target.questField = {layer:layout.layer, nodes:nodes.value};
      ready = true;
      return ok({
        dispose,
        nodes:nodes.value,
        publish() {
          if (sceneEntry) delete target.questField;
          questField?.destroy(false);
          runtime.questPresentation.adopt(presentation);
          field.presentation = runtime.questPresentation;
          runtime.questPresentation.setForeground(!document.hidden);
          questField = field;
        },
      });
    } finally {
      if (!ready) dispose();
    }
  };
  const disposeQuestBattle = () => {
    const battle = runtime.questBattle;
    runtime.questBattle = null;
    if (failedBattle === battle) failedBattle = null;
    if (battle) void battle.dispose().catch(error => console.error(error));
  };
  const questHud = new QuestBattleHud(document.querySelector("#quest-battle-hud"), option => {
    if (!questInputAvailable()) return;
    try {
      const now = performance.now();
      runtime.gameAssets.changeActiveQuestOption(option, now);
      renderQuestHud(now);
      if (questField && runtime.gameAssets.questForeground)
        questHud.presentRevivalEvents(runtime.questPresentation.takeRevivalEvents());
    } catch (error) {
      showError(error, "クエストの戦闘設定を変更できませんでした。", "QUEST_OPTION_FAILED");
    }
  }, (kind, instance_id) => {
    if (!questInputAvailable()) return;
    try {
      const acquired = runtime.gameAssets.selectActiveQuestAction({kind, instance_id});
      if (!acquired.ok) throw new Error(acquired.error);
      renderQuestHud(performance.now());
    } catch (error) {
      showError(error, "戦闘の行動を予約できませんでした。", "QUEST_ACTION_FAILED");
    }
  }, () => runtime.gameAssets.readCharacterFallbackImage());
  runtime.deferQuestRevivalHp = update => questHud.deferRevivalHp(update);
  runtime.cancelQuestInput = () => { view.cancelPointer(); questHud.cancelGestures(); };
  view.onCommit = name => {
    questDamage = null;
    disposeQuestField();
    if (runtime.questBattle?.completed) disposeQuestBattle();
    questHud.cancelGestures();
    runtime.questVoice.stop();runtime.questPresentation.clear();deletionUI.setScene(name);
    presentationSpeed = 1;
    startSettings.setScene(name);
    assetAddTitle.hidden = name !== "title";
    assetSettings.hidden = name !== "title";
    if (assetSettings.hidden) assetSettings.open = false;
  };
  let frame;
  let updatingBattle = null;
  const waveRetry = document.querySelector("#quest-wave-retry");
  const advanceBattle = battle => {
    updatingBattle = battle;
    if (!waveRetry.hidden) waveRetry.disabled = true;
    void boundary(() => battle.update()).then(result => {
      if (runtime.questBattle !== battle || battle.signal.aborted) return;
      const updated = result.ok ? result.value : result;
      if (!updated.ok) {
        failedBattle = battle;
        waveRetry.hidden = !battle.canRetryWaveEnd;
        if (updated.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED") {
          showError({error:updated.error, backupPath:updated.backupPath},
            "クエストの再開データを復元できませんでした。保存済みデータを確認してください。", updated.code);
        } else {
          showError(updated.error, "クエストの進行を続けられませんでした。", "QUEST_UPDATE_FAILED");
        }
      } else if (failedBattle === battle) {
        runtime.gameAssets.resetQuestClock();
        failedBattle = null;
        waveRetry.hidden = true;
        document.querySelector("#error").hidden = true;
      }
    }).finally(() => {
      if (updatingBattle === battle) {
        updatingBattle = null;
        waveRetry.disabled = false;
      }
    });
  };
  waveRetry.onclick = () => {
    const battle = runtime.questBattle;
    if (battle && battle === failedBattle && updatingBattle !== battle &&
        battle.canRetryWaveEnd && runtime.gameAssets.questForeground)
      advanceBattle(battle);
  };
  const tick = () => {
    try {
      const now = performance.now();
      if (!failedBattle) runtime.gameAssets.tickQuestClock(now);
      renderQuestHud(now);
      runtime.questVoice.tick(now, runtime.questBattle?.waveAwaitingDisplay);
      if (questField && runtime.gameAssets.questForeground) {
        const drawn = questField.render(runtime.questPresentation.elapsedSeconds());
        if (!drawn.ok) throw new Error(drawn.error);
      }
      const damageHandler = questDamage && questDamage.scene === view.current ? questDamage.handler : null;
      if ((questField || damageHandler) && runtime.gameAssets.questForeground) {
        const ready = runtime.questPresentation.takeBattleDamage();
        if (!ready.ok) throw new Error(ready.error);
        if (ready.value.length) {
          if (damageHandler) damageHandler(ready.value);
          else questField?.presentDamageBatch(ready.value);
        }
      }
      const battle = runtime.questBattle;
      if (battle && updatingBattle !== battle && failedBattle !== battle && runtime.gameAssets.questForeground)
        advanceBattle(battle);
    } catch (error) {
      waveRetry.hidden = true;
      runtime.questResults?.waveTransition(false);
      disposeQuestBattle();
      disposeQuestField();
      questHud.render(null);
      showError(error, "クエストの演出を続けられませんでした。", "QUEST_PRESENTATION_FAILED");
      return;
    }
    frame=requestAnimationFrame(tick);
  };
  frame=requestAnimationFrame(tick);
  runtime.disposeLocalControllers = () => {
    runtime.questResults?.waveTransition(false);
    waveRetry.hidden = true;
    waveRetry.onclick = null;
    questDamage = null;
    disposeQuestField();
    disposeQuestBattle();
    runtime.gameAssets.detachQuestClock();
    questHud.destroy();
    cancelAnimationFrame(frame);lifecycle.abort();deletionChannel.close();dictionaryChannel.close();deletionUI.destroy();runtime.questVoice.destroy();
    startSettings.setScene(null);
    assetAddTitle.hidden = true;
    assetSettings.hidden = true;
  };
  runtime.questPresentation.setForeground(!document.hidden);
  runtime.gameAssets.setQuestForeground(!document.hidden);
  runtime.questVoice.setForeground(!document.hidden);
  return {
    deletionUI,
  };
}

retry.addEventListener("click", () => initialize(false));
async function repairSelection(scan) {
  if (!repairAssets || starting || importing) return;
  importing = true;
  for (const picker of repairPickers) picker.disabled = true;
  message.textContent = "選んだ素材を照合しています…";
  const signal = new AbortController().signal;
  const restored = await boundary(async () => repairCommittedImportedAssets(repairAssets, await scan(signal),
    ({name, paths, damaged, sha256}) => window.confirm([
      `「${name}」の破損したコピーを退避し、選んだファイルで修復しますか？`,
      `照合済み SHA-256 ${sha256}`, ...paths.map(path => damaged.includes(path) ? `${path}（退避して修復）` : path),
    ].join("\n")), {signal}));
  importing = false;
  for (const picker of repairPickers) picker.disabled = false;
  if (restored.ok) await initialize(false);
  else message.textContent = userError(restored.code ?? "ASSET_REPAIR_FAILED",
    `素材を復元できませんでした。\n${restored.error}`);
}

repairFilePicker.addEventListener("click", () => {
  if (!starting && !importing && repairAssets) repairFileInput.click();
});
repairFileInput.addEventListener("change", () => {
  const file = repairFileInput.files[0];
  repairFileInput.value = "";
  if (file) void repairSelection(() => selectedFiles([file]));
});
repairFolderPicker.addEventListener("click", async () => {
  if (starting || importing || !repairAssets) return;
  if (typeof window.showDirectoryPicker !== "function") {
    repairFolderInput.click();
    return;
  }
  try {
    const directory = await window.showDirectoryPicker({mode:"read"});
    await repairSelection(signal => countImportDirectory(directory, signal));
  } catch (error) {
    if (error.name !== "AbortError") message.textContent = userError("ASSET_IMPORT_FOLDER_OPEN_FAILED",
      "フォルダーを開けませんでした。", error);
  }
});
repairFolderInput.addEventListener("change", () => {
  const files = [...repairFolderInput.files];
  repairFolderInput.value = "";
  if (files.length) void repairSelection(() => selectedFiles(files));
});
repairZipPicker.addEventListener("click", () => {
  if (!starting && !importing && repairAssets) repairZipInput.click();
});
repairZipInput.addEventListener("change", () => {
  const archive = repairZipInput.files[0];
  repairZipInput.value = "";
  if (archive) void repairSelection(async signal =>
    (await readZipEntries(archive, signal)).map(location => ({size:location.entry.uncompressed,
      useFile:use => withZipEntry(archive, location, signal, use)})));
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
document.querySelector("#recovery-import-prev").addEventListener("click", () => { importPage--; renderImportPage(); });
document.querySelector("#recovery-import-next").addEventListener("click", () => { importPage++; renderImportPage(); });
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
