import {boundary} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {applyPublishedDictionary} from "./dictionary-release-apply.js";
import {repairSavedDictionaryRelease} from "./dictionary-release-repair.js";

export async function showDictionaryRepair(status) {
  status.textContent = "使用中の辞書を確認しています…";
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
}

export async function showDictionaryUpdate(status, options) {
  status.textContent = "素材辞書の更新を確認しています…";
  const attempt = await boundary(() => applyPublishedDictionary({
    ...options,
    onProgress(task, done, total) { status.textContent = `${task} ${done}/${total}`; },
  }));
  const result = attempt.ok ? attempt.value : attempt;
  status.textContent = result.ok
    ? result.value.changed ? "素材辞書を更新しました。" : "適用できる新しい素材辞書はありません。"
    : [result.error, result.path].filter(Boolean).join("\n");
  if (!result.ok && (result.kind !== "deferred" || result.logContext?.stage === "verify_build_dictionary_compatibility"))
    reportError("ASSET_DICTIONARY_UPDATE_FAILED", {
      component:"distribution", operation:"apply_dictionary_generation", exception:result.exception,
      detail:{...result.logContext, path:result.path, diagnostic:result.diagnostic, http_status:result.httpStatus},
    });
}
