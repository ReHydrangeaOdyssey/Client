import {createErrorEvent} from "./error-log-event.js";
import {appendLogLine, initializeLogFile, snapshotLog} from "./error-log-storage.js";

const queueLimit = 64;
const recorded = new WeakSet();
let pending = Promise.resolve();
let queued = 0;
let dropped = 0;
let unavailable = false;
let started = false;

function notify() {
  const state = [
    unavailable ? "エラーログの保存先を利用できませんでした。" : "",
    dropped ? `記録できなかったエラー：${dropped} 件` : "",
  ].filter(Boolean).join(" ");
  globalThis.document?.querySelectorAll?.("[data-error-log-status]").forEach(output => {
    output.textContent = state;
  });
  return state;
}

export function reportError(code, {
  component = "client", operation = "report", detail, exception, occurrence,
} = {}) {
  if (!started || exception?.name === "AbortError") return;
  if (occurrence && typeof occurrence === "object") {
    if (recorded.has(occurrence)) return;
    recorded.add(occurrence);
  }
  if (queued >= queueLimit) {
    dropped++;
    notify();
    return;
  }
  let line;
  try {
    const event = createErrorEvent(code, {component, operation, detail, exception,
      document:globalThis.document, origin:globalThis.location?.origin});
    line = JSON.stringify(event) + "\n";
  } catch {
    dropped++;
    notify();
    return;
  }
  queued++;
  pending = pending.then(async () => {
    try {
      await appendLogLine(line);
      unavailable = false;
    } catch {
      unavailable = true;
      dropped++;
    } finally {
      queued--;
      notify();
    }
  });
}

export function startErrorLog() {
  if (started) return;
  started = true;
  pending = initializeLogFile().catch(() => {
    unavailable = true;
    notify();
  });
  globalThis.addEventListener("error", event => {
    reportError(event.error ? undefined : "RESOURCE_LOAD_FAILED", {
      component:"browser", operation:"uncaught_error", exception:event.error, occurrence:event.error,
    });
  }, true);
  globalThis.addEventListener("unhandledrejection", event => {
    reportError(undefined, {
      component:"browser", operation:"unhandled_rejection", exception:event.reason, occurrence:event.reason,
    });
  });
  document.querySelectorAll("[data-error-log-download]").forEach(button => {
    button.addEventListener("click", async () => {
      const result = button.parentElement.querySelector("[data-error-log-result]");
      button.disabled = true;
      const accepted = pending;
      try {
        await accepted;
        const snapshot = await snapshotLog();
        if (snapshot.tooLarge) {
          result.textContent = "エラーログが大きいため、一貫したコピーを取得できませんでした。";
          return;
        }
        const url = URL.createObjectURL(snapshot.blob);
        try {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = "error.log";
          anchor.click();
          result.textContent = "error.log のダウンロードを要求しました。" +
            (snapshot.incomplete ? " ログに不完全な行が含まれています。" : "");
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 0);
        }
      } catch (exception) {
        result.textContent = "確定済みのエラーログを取得できませんでした。";
        reportError("ERROR_LOG_EXPORT_FAILED", {component:"error_log", operation:"export", exception});
      } finally {
        button.disabled = false;
      }
    });
  });
}
