import {fail, ok} from "../shared/io.js";
import {enterQuestSession} from "./quest-entry.js";
import {readQuestStartSettings} from "./quest-start-settings.js";

export function installOfflineQuestEntry(runtime, {
  partyView, current, getHomeVisit, getGeneration, checkReady, getBattleEntry,
  questPartyMessages, sceneErrors, showError,
}) {
  const enterQuest = async (acquire, visit, from = runtime.active, continueTransition, deferAcquisition = false) => {
    const result = await enterQuestSession({
      acquire,
      continueTransition,
      deferAcquisition,
      preflight: async () => {
        const generation = getGeneration();
        for (const name of ["quest_buttle", "result_quest"]) {
          const ready = await checkReady(name, generation);
          if (!ready.ok) return {...ready, error: name + " — " + ready.error};
        }
        return ok(null);
      },
      prepare: getBattleEntry(),
      attach: runtime.attachQuestBattle,
      current,
      canEnter: () => current() && runtime.active === from && getHomeVisit() === visit,
      activateClock: wave => {
        const layout = runtime.questPresentation.ensureWave(wave);
        return layout.ok ? runtime.gameAssets.activateQuestClock(wave) : layout;
      },
      detachClock: wave => runtime.gameAssets.detachQuestClock(wave),
    });
    const recoveryScene = runtime.active === from || runtime.active?.scene === "quest_buttle" ||
      (result.sceneRestored && runtime.active?.scene === from?.scene);
    if (!result.ok && current() && recoveryScene && result.savedWaveIndex !== undefined)
      runtime.offerQuestEntryRecovery?.(result);
    return result;
  };
  runtime.startOfflineQuest = async (questId, continueTransition) => {
    if (partyView.editing) return {...fail("編成の編集中です。"), userMessage:"先に編成を保存するか、編成画面を閉じてください。"};
    const scene = runtime.active;
    const visit = getHomeVisit();
    const started = await enterQuest(canEnter => runtime.gameAssets.startQuestWave(questId, async () => {
      const snapshot = await runtime.questParty.snapshot();
      if (!snapshot.ok) return snapshot;
      const settings = await readQuestStartSettings();
      if (!canEnter()) return fail("クエストの開始操作が更新されました。");
      // Unix epoch microseconds = browser wall-clock milliseconds × 1000.
      return ok({...snapshot.value, settings, epochMicroseconds: BigInt(Date.now()) * 1000n});
    }), visit, scene, continueTransition, true);
    const sameScreen = runtime.active === scene && getHomeVisit() === visit;
    const returned = started.sceneRestored && runtime.active?.scene === scene?.scene;
    if (!started.ok && current() &&
        (sameScreen || returned || started.sceneRecoveryError || started.savedWaveIndex !== undefined)) {
      const message = started.savedWaveIndex !== undefined
        ? `Wave ${started.savedWaveIndex} の開始データは保存済みです。ホームからクエストを再開してください。`
        : Object.hasOwn(questPartyMessages, started.code) ? questPartyMessages[started.code]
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

  return enterQuest;
}
