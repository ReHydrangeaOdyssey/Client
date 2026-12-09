import {boundary} from "../shared/io.js";
import {QuestBattleController} from "./quest-battle-controller.js";

export function installQuestBattleLifecycle(runtime, showError) {
  let failedBattle = null;
  const questInputAvailable = () => runtime.gameAssets.questForeground &&
    runtime.questBattle?.acceptsInput && runtime.questBattle !== failedBattle;
  runtime.attachQuestBattle = (session, display) => {
    const controller = new QuestBattleController(runtime.gameAssets, session, display, runtime.questResults);
    disposeQuestBattle();
    waveRetry.hidden = true;
    runtime.questBattle = controller;
    return controller;
  };
  const disposeQuestBattle = () => {
    const battle = runtime.questBattle;
    runtime.questBattle = null;
    if (failedBattle === battle) failedBattle = null;
    if (battle) void battle.dispose().catch(error => console.error(error));
  };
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
        } else if (updated.kind === "reward_scene_pending") {
          showError({error:updated.error, scene:updated.retryScene ?? "result_quest"},
            "確定済みのクエスト報酬を表示できませんでした。", updated.code ?? "QUEST_REWARD_SCENE_FAILED");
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
  return {
    questInputAvailable,
    disposeQuestBattle,
    tickClock(now) {
      if (!failedBattle) runtime.gameAssets.tickQuestClock(now);
    },
    advance() {
      const battle = runtime.questBattle;
      if (battle && updatingBattle !== battle && failedBattle !== battle && runtime.gameAssets.questForeground)
        advanceBattle(battle);
    },
    hideRetry() { waveRetry.hidden = true; },
    disposeRetry() {
      waveRetry.hidden = true;
      waveRetry.onclick = null;
    },
  };
}
