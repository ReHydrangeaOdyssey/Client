import {userError} from "../shared/user-error.js";
import {gameDataError, showMasterDiagnostics} from "./game-data-diagnostics.js";

export function watchStartupPreparation(deadline, pending) {
  let expired = false;
  const check = () => {
    if (!expired && performance.now() >= deadline) {
      expired = true;
      pending();
    }
  };
  const timer = setTimeout(check, Math.max(0, Math.ceil(deadline - performance.now())));
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
  };
  document.addEventListener("visibilitychange", check);
  return {finish() { check(); stop(); }, stop};
}

export function createStartupProgress({message, progress, count, byteCount}) {
  let phase = "";
  let suspended = false;
  return {
    get phase() { return phase; },
    reset() {
      byteCount.hidden = true;
      phase = "端末準備";
      suspended = false;
    },
    suspend() { suspended = true; this.finish(); },
    finish() {
      if (progress) progress.hidden = true;
      if (count) count.hidden = true;
      byteCount.hidden = true;
    },
    update(signal, task, completed, total, bytes) {
      if (signal.aborted || suspended) return;
      const sameTask = phase === task;
      phase = task;
      message.textContent = task;
      progress.hidden = false;
      count.hidden = total === null;
      if (bytes) {
        const format = new Intl.NumberFormat("ja-JP");
        byteCount.hidden = false;
        byteCount.textContent = `受信済み ${format.format(bytes.received)} バイト` +
          (Number.isSafeInteger(bytes.total) ? ` ／ 対象 ${format.format(bytes.total)} バイト` : "");
      } else if (!sameTask) {
        byteCount.hidden = true;
      }
      if (total === null) progress.removeAttribute("value");
      else {
        progress.max = total;
        progress.value = completed;
        count.textContent = `${completed} / ${total}`;
      }
    },
  };
}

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
  if (outcome.setup) retry.textContent = outcome.initialTitlePending ? "タイトル表示を再試行" : "タイトルへ進む";
  if (outcome.setup && outcome.publication && outcome.publication.stored < outcome.publication.total)
    retry.textContent = "準備済みの機能を利用";
  recoveryDescription.textContent = outcome.setup
    ? outcome.initialTitlePending
      ? "タイトルに必要な画像や音声を追加してください。準備ができるとタイトルが開きます。"
      : "ゲームに必要な画像や音声を追加し、準備ができたらタイトルへ進んでください。"
    : "タイトルを準備できませんでした。";
  message.textContent = outcome.setup && !outcome.error
    ? "初回の準備"
    : signal.aborted
    ? "ダウンロードを中止しました。再試行すると保存済みのファイルを確認して再開します。"
    : gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
      outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
  startupErrorContext.hidden = signal.aborted || typeof outcome.path !== "string";
  if (!startupErrorContext.hidden) {
    const cause = typeof outcome.diagnostic === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(outcome.diagnostic)
      ? `\n原因コード：${outcome.diagnostic}` : "";
    startupErrorContext.querySelector("p").textContent = `処理：${startupPhase}\n対象：${outcome.path}${cause}`;
  }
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
