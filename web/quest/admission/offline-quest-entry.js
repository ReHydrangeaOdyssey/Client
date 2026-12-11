import {boundary, fail, ok} from "../../shared/io.js";
import {enterQuestSession} from "./quest-entry.js";
import {readQuestStartSettings} from "./quest-start-settings.js";

export function installOfflineQuestEntry(runtime, {
  partyView, current, getHomeVisit, getGeneration, checkReady, getBattleEntry,
  questPartyMessages, sceneErrors, showError, runAdmission,
}) {
  const enterQuest = async (acquire, visit, from = runtime.active, continueTransition, deferAcquisition = false,
    selectionCurrent = () => true) => {
    if (runtime.questEntryRecoveryPending?.()) {
      const message = "先に保存済みデータの復旧案内を確認してください。";
      return {...fail(message), userMessage:message};
    }
    const generation = getGeneration();
    const valid = () => current() && getGeneration() === generation && selectionCurrent();
    const atOrigin = () => valid() && runtime.active === from && getHomeVisit() === visit;
    const prepare = admission => enterQuestSession({
      acquire,
      continueTransition: admission ? undefined : continueTransition,
      deferAcquisition: Boolean(admission) || deferAcquisition,
      admission,
      // Staged admission validates the actual Scene and its critical resources before acquisition.
      preflight: admission ? undefined : async () => {
        const ready = await checkReady("quest_battle", generation);
        return ready.ok ? ready : {...ready, error:"quest_battle — " + ready.error};
      },
      prepare: getBattleEntry(),
      attach: runtime.attachQuestBattle,
      current:valid,
      canEnter: admission ? () => valid() && admission.valid() : atOrigin,
      activateClock: wave => {
        const layout = runtime.questPresentation.ensureWave(wave);
        return layout.ok ? runtime.gameAssets.activateQuestClock(wave) : layout;
      },
      detachClock: wave => runtime.gameAssets.detachQuestClock(wave),
    });
    if (!atOrigin()) return fail("クエストの開始操作が更新されました。");
    const result = runAdmission
      ? await runAdmission({origin:from, continueTransition, current, requestCurrent:valid, prepare})
      : await prepare();
    const recoveryScene = runtime.active === from || ["quest_battle", "loading"].includes(runtime.active?.scene) ||
      (result.sceneRestored && runtime.active?.scene === from?.scene);
    if (!result.ok && current() && recoveryScene && (result.savedWaveIndex !== undefined ||
        result.questCleanupError || result.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED"))
      runtime.offerQuestEntryRecovery?.(result);
    return result;
  };
  runtime.startOfflineQuest = async (questId, revision, continueTransition) => {
    if (partyView.editing) return {...fail("編成の編集中です。"), userMessage:"先に編成を保存するか、編成画面を閉じてください。"};
    const scene = runtime.active;
    const visit = getHomeVisit();
    const selected = () => runtime.gameAssets.questCatalogRevision === revision && !partyView.editing;
    const checked = await boundary(() => runtime.questParty.snapshot());
    const entrance = checked.ok ? checked.value : checked;
    const started = !entrance.ok ? entrance : await enterQuest((canEnter, admission, beforeAllocation) => {
      const resources = admission?.resources;
      const verifyParty = revision => runtime.questParty.checkStartRevision(revision);
      resources?.registerAssetCheck(() => verifyParty(entrance.value.party_revision));
      return runtime.gameAssets.startQuestWave(questId, async () => {
        const settings = await readQuestStartSettings();
        if (!canEnter()) return fail("クエストの開始操作が更新されました。");
        return ok({...entrance.value, settings});
      }, {current:canEnter, beforeAllocation, setStage:admission?.setStage,
        verifyParty:resources ? undefined : verifyParty, verifyResources:resources?.verifyLocked});
    },
    visit, scene, continueTransition, true, selected);
    const sameScreen = runtime.active === scene && getHomeVisit() === visit;
    const returned = started.sceneRestored && runtime.active?.scene === scene?.scene;
    if (!started.ok && current() &&
        (sameScreen || returned || started.sceneRecoveryError || started.questCleanupError ||
          started.savedWaveIndex !== undefined)) {
      const message = started.userMessage ?? (started.questCleanupError
        ? "クエストの安全な停止を確認できませんでした。復旧案内を確認してください。"
        : started.savedWaveIndex !== undefined
        ? `Wave ${started.savedWaveIndex} の開始データは保存済みです。復旧案内に従ってクエストを再開してください。`
        : started.code === "QUEST_CHECKPOINT_RECOVERY_REQUIRED" ? "保存の確定結果を確認してください。"
        : Object.hasOwn(questPartyMessages, started.code) ? questPartyMessages[started.code]
        : started.dataType === "game_assets" || Object.hasOwn(sceneErrors, started.code) ||
          ["QUEST_START_REWARD_CAPACITY", "QUEST_DATA_MISSING", "QUEST_DATA_UNAVAILABLE",
            "QUEST_PUBLISHED_DATA_INVALID", "QUEST_BATTLE_SCENE_NOT_CONFIGURED", "QUEST_SKILL_BLOCKED_SPEC"].includes(started.code)
          ? started.error : "クエストを開始できませんでした。");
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
