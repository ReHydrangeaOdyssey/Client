import {userError} from "../shared/user-error.js";
import {gameDataError, showMasterDiagnostics} from "./game-data-diagnostics.js";

export function showStartupDistributionStatus(outcome) {
  const distributionStatus = document.querySelector("#startup-distribution-status");
  distributionStatus.hidden = !outcome.publication;
  if (outcome.publication) {
    const {stored, total} = outcome.publication;
    distributionStatus.textContent = "配布ファイルの保存 " + stored + "/" + total + " 件" +
      (stored < total ? "。一部の機能はデータを取得するまで利用できません。" : "。");
  }
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), outcome);
}

export function showStartupRecovery(outcome, {
  signal, startupPhase, retry, redownload, recoveryDescription, message, startupErrorContext,
  repairAssets, repairFilePicker, repairFolderPicker, repairFolderInput, repairZipPicker,
}) {
  document.querySelector("#loading").hidden=true;
  if (outcome.setup) retry.textContent = "タイトルへ進む";
  if (outcome.setup && outcome.publication && outcome.publication.stored < outcome.publication.total)
    retry.textContent = "準備済みの機能を利用";
  recoveryDescription.textContent = outcome.setup
    ? "ゲームに必要な画像や音声を追加し、準備ができたらタイトルへ進んでください。"
    : "タイトルを準備できませんでした。";
  message.textContent = outcome.setup && !outcome.error
    ? "初回の準備"
    : signal.aborted
    ? "ダウンロードを中止しました。再試行すると保存済みのファイルを確認して再開します。"
    : gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
      outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
  startupErrorContext.hidden = signal.aborted || typeof outcome.path !== "string";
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
}
