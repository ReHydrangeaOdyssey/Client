import {userError} from "../shared/user-error.js";

export const canDiscardQuestData = result =>
  ["corrupt", "unsupported", "resume_verified", "defeat_verified"].includes(result?.kind) && typeof result.checkpointDigest === "string";

export function createQuestRecoveryUI(runtime, {
  questRecoveryPanel, questRecoveryStatus, questRecoveryRetry, questRecoveryDelete, questResume, getBattleEntry, isBusy,
}) {
  const questRecoveryTitle = document.querySelector("#offline-quest-recovery-title");
  return result => {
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
    questResume.disabled = getBattleEntry() === null || isBusy();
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
        if (!getBattleEntry()) questRecoveryStatus.textContent += " この配布にはクエスト戦闘画面の設定がありません。";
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
}
