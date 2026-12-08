import {fail} from "../shared/io.js";

export function createGameDataPreparation(runtime, {
  dataRetry, dataStatus, current, refreshQuestSelection, verifyQuestResume,
  refreshRewardItems, refreshOfflineEconomy, refreshDrawControls, questPartyMessages, showError,
}) {
  return async (redownload, alreadyPrepared) => {
    dataRetry.disabled = true;
    try {
      const result = alreadyPrepared ?? await runtime.gameAssets.prepare({
        redownload, onProgress: dataStatus.onProgress,
      });
      dataStatus.showDataStatus(result);
      if (current() && (result.ok || result.publication))
        refreshQuestSelection();
      if (current()) await verifyQuestResume();
      if (current() && runtime.gameAssets.hasPublishedCandidate) {
        refreshRewardItems();
        await refreshOfflineEconomy();
        await refreshDrawControls();
      }
      if (!current()) return result;
      runtime.questPartyState = await runtime.questParty.read();
      if (!runtime.questPartyState.ok) {
        const {error, code} = runtime.questPartyState;
        if (Object.hasOwn(questPartyMessages, code)) showError(error, questPartyMessages[code], code);
        else showError(error, "保存したクエストの編成を読み込めませんでした。", "QUEST_PARTY_READ_FAILED");
      }
      return result;
    } catch (error) {
      const result = fail(error?.message ?? error);
      dataStatus.showDataStatus(result);
      return result;
    }
    finally {
      dataStatus.finish();
    }
  };
}
