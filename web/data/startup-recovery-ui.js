import {gameDataError, showMasterDiagnostics, writerStopMessage} from "./game-data-diagnostics.js";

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
      const determinate = Number.isSafeInteger(total) && total > 0 &&
        Number.isSafeInteger(completed) && completed >= 0 && completed <= total;
      count.hidden = !determinate;
      if (Number.isSafeInteger(bytes?.received) && bytes.received >= 0) {
        const format = new Intl.NumberFormat("ja-JP");
        byteCount.hidden = false;
        byteCount.textContent = `受信済み ${format.format(bytes.received)} バイト` +
          (Number.isSafeInteger(bytes.total) ? ` ／ 対象 ${format.format(bytes.total)} バイト` : "");
      } else if (!sameTask) {
        byteCount.hidden = true;
      }
      if (!determinate) progress.removeAttribute("value");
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
      (stored < total ? "。残りの配布ファイルを取得すると準備が完了します。" : "。");
  }
  showMasterDiagnostics(document.querySelector("#startup-master-diagnostics"), outcome);
}

export function showStartupRecovery(outcome, {
  signal, startupPhase, retry, redownload, recoveryDescription, message, startupErrorContext,
}) {
  document.querySelector("#loading").hidden=true;
  retry.textContent = outcome.initialTitlePending ? "タイトル表示を再試行"
    : outcome.setup ? "初回準備を再試行" : "起動を再試行";
  recoveryDescription.textContent = outcome.setup
    ? "初回準備が完了するとタイトルが開きます。以下の案内を確認してください。"
    : "タイトルを準備できませんでした。";
  message.textContent = outcome.setup && !outcome.error
    ? "初回の準備"
    : signal.aborted
    ? "ダウンロードを中止しました。再試行すると保存済みのファイルを確認して再開します。"
    : gameDataError(outcome, outcome.startupCode ?? "STARTUP_FAILED",
      outcome.startupMessage ?? "ゲームを起動できませんでした。起動をもう一度お試しください。");
  const path = outcome.path ?? outcome.logContext?.path;
  const oldData = outcome.previousActive === true ? "保存済みの検証済みデータで利用できる機能は継続できます。"
    : outcome.previousActive === false ? "代わりに利用できる検証済みデータがありません。" : "";
  startupErrorContext.hidden = signal.aborted || (typeof path !== "string" && !oldData);
  if (!startupErrorContext.hidden) {
    const diagnostic = outcome.diagnostic ?? outcome.reason ?? outcome.logContext?.diagnostic;
    const cause = typeof diagnostic === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(diagnostic)
      ? `\n原因コード：${diagnostic}` : "";
    const phase = outcome.logContext?.stage ?? startupPhase;
    startupErrorContext.querySelector("p").textContent =
      [`処理：${phase}`, typeof path === "string" ? `対象：${path}` : "", oldData].filter(Boolean).join("\n") + cause;
  }
  redownload.disabled=!window.isSecureContext||!navigator.storage?.getDirectory;
  if (outcome.kind === "invalid_published_data") redownload.textContent = "修正版を確認";
  if (outcome.code === "ASSET_LOCAL_MISSING" || outcome.startupCode === "ASSET_LOCAL_MISSING")
    redownload.hidden = true;
  if (outcome.reason === "writer_stop_unconfirmed") {
    retry.textContent = "復旧を再試行";
    redownload.hidden = true;
    if (!signal.aborted) message.textContent += "\n" + writerStopMessage;
  }
}
