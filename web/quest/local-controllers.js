import {boundary, fail, ok} from "../shared/io.js";
import {audioErrorMessages} from "../data/game-data-diagnostics.js";
import {QuestStartSettings} from "./quest-start-settings.js";
import {QuestPresentation} from "./quest-presentation.js";
import {QuestBattleHud} from "./quest-battle-hud.js";
import {installQuestFieldController} from "./quest-field-controller.js";
import {QuestBattleController} from "./quest-battle-controller.js";
import {QuestVoiceController} from "./quest-voice.js";
import {installQuestForeground} from "./quest-foreground.js";
import {installLocalDataUI} from "../data/local-data-ui.js";

export function installLocalControllers(runtime, view, audio, showError, {assetAddTitle, assetSettings}) {
  const startSettings = new QuestStartSettings(document.querySelector("#quest-start-settings"));
  startSettings.setScene(null);
  runtime.questPresentation = new QuestPresentation();
  runtime.questEvents = new EventTarget();
  runtime.questVoice = new QuestVoiceController(runtime.questPresentation,audio,view.assets,
    event=>runtime.questEvents.dispatchEvent(new CustomEvent(event.kind,{detail:event})),
    (detail,code)=>showError(detail,audioErrorMessages[code]??"クエストの音声を再生できませんでした。",code??"QUEST_VOICE_FAILED"));
  const disposeForeground = installQuestForeground(runtime, audio, {
    cancelGestures: () => questHud.cancelGestures(), showError,
  });
  const localDataUI = installLocalDataUI(view, {
    stopVoice: () => runtime.questVoice.stop(),
    itemBalances: state => runtime.gameAssets.itemBalances(state),
  });
  const {deletionUI} = localDataUI;
  let presentationSpeed = 1;
  let failedBattle = null;
  const questInputAvailable = () => runtime.gameAssets.questForeground &&
    runtime.questBattle?.acceptsInput && runtime.questBattle !== failedBattle;
  const renderQuestHud = now => {
    const speed = questHud.render(runtime.gameAssets.activeQuestBattleHud(), questInputAvailable());
    if (speed === presentationSpeed) return;
    const changed = runtime.questPresentation.changeSpeed(now, speed);
    if (!changed.ok) throw new Error(changed.error);
    presentationSpeed = speed;
  };
  runtime.attachQuestBattle = (session, display) => {
    const controller = new QuestBattleController(runtime.gameAssets, session, display, runtime.questResults);
    disposeQuestBattle();
    waveRetry.hidden = true;
    runtime.questBattle = controller;
    return controller;
  };
  const fieldController = installQuestFieldController(runtime, view);
  const disposeQuestBattle = () => {
    const battle = runtime.questBattle;
    runtime.questBattle = null;
    if (failedBattle === battle) failedBattle = null;
    if (battle) void battle.dispose().catch(error => console.error(error));
  };
  const questHud = new QuestBattleHud(document.querySelector("#quest-battle-hud"), option => {
    if (!questInputAvailable()) return;
    try {
      const now = performance.now();
      runtime.gameAssets.changeActiveQuestOption(option, now);
      renderQuestHud(now);
      if (fieldController.hasField && runtime.gameAssets.questForeground)
        questHud.presentRevivalEvents(runtime.questPresentation.takeRevivalEvents());
    } catch (error) {
      showError(error, "クエストの戦闘設定を変更できませんでした。", "QUEST_OPTION_FAILED");
    }
  }, (kind, instance_id) => {
    if (!questInputAvailable()) return;
    try {
      const acquired = runtime.gameAssets.selectActiveQuestAction({kind, instance_id});
      if (!acquired.ok) throw new Error(acquired.error);
      renderQuestHud(performance.now());
    } catch (error) {
      showError(error, "戦闘の行動を予約できませんでした。", "QUEST_ACTION_FAILED");
    }
  }, () => runtime.gameAssets.readCharacterFallbackImage());
  runtime.deferQuestRevivalHp = update => questHud.deferRevivalHp(update);
  runtime.cancelQuestInput = () => { view.cancelPointer(); questHud.cancelGestures(); };
  view.onCommit = name => {
    fieldController.clearDamage();
    fieldController.dispose();
    if (runtime.questBattle?.completed) disposeQuestBattle();
    questHud.cancelGestures();
    runtime.questVoice.stop();runtime.questPresentation.clear();deletionUI.setScene(name);
    presentationSpeed = 1;
    startSettings.setScene(name);
    assetAddTitle.hidden = name !== "title";
    assetSettings.hidden = name !== "title";
    if (assetSettings.hidden) assetSettings.open = false;
  };
  let frame;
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
  const tick = () => {
    try {
      const now = performance.now();
      if (!failedBattle) runtime.gameAssets.tickQuestClock(now);
      renderQuestHud(now);
      runtime.questVoice.tick(now, runtime.questBattle?.waveAwaitingDisplay);
      fieldController.renderFrame();
      const battle = runtime.questBattle;
      if (battle && updatingBattle !== battle && failedBattle !== battle && runtime.gameAssets.questForeground)
        advanceBattle(battle);
    } catch (error) {
      waveRetry.hidden = true;
      runtime.questResults?.waveTransition(false);
      disposeQuestBattle();
      fieldController.dispose();
      questHud.render(null);
      showError(error, "クエストの演出を続けられませんでした。", "QUEST_PRESENTATION_FAILED");
      return;
    }
    frame=requestAnimationFrame(tick);
  };
  frame=requestAnimationFrame(tick);
  runtime.disposeLocalControllers = () => {
    runtime.questResults?.waveTransition(false);
    waveRetry.hidden = true;
    waveRetry.onclick = null;
    fieldController.clearDamage();
    fieldController.dispose();
    disposeQuestBattle();
    runtime.gameAssets.detachQuestClock();
    questHud.destroy();
    cancelAnimationFrame(frame);
    disposeForeground();
    localDataUI.dispose();
    runtime.questVoice.destroy();
    startSettings.setScene(null);
    assetAddTitle.hidden = true;
    assetSettings.hidden = true;
  };
  runtime.questPresentation.setForeground(!document.hidden);
  runtime.gameAssets.setQuestForeground(!document.hidden);
  runtime.questVoice.setForeground(!document.hidden);
  return {
    deletionUI,
  };
}
