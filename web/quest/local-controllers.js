import {audioErrorMessages} from "../data/game-data-diagnostics.js";
import {QuestStartSettings} from "./quest-start-settings.js";
import {QuestPresentation} from "./quest-presentation.js";
import {QuestBattleHud} from "./quest-battle-hud.js";
import {installQuestFieldController} from "./quest-field-controller.js";
import {installQuestBattleLifecycle} from "./quest-battle-lifecycle.js";
import {QuestVoiceController} from "./quest-voice.js";
import {installQuestForeground} from "./quest-foreground.js";
import {installDisplayModelSettings} from "./display-model-settings-ui.js";
import {installLocalDataUI} from "../data/local-data-ui.js";

export function installLocalControllers(runtime, view, audio, showError, {openSettings, assetSettings, repairResultScene}) {
  const disposeDisplaySettings = installDisplayModelSettings(document.querySelector("#display-model-settings"), {
    gameAssets:() => runtime.gameAssets,
    assets:view.assets,
    current:() => runtime.active?.scene === "title" && assetSettings.open && !runtime.loading,
  });
  const startSettings = new QuestStartSettings(document.querySelector("#quest-start-settings"));
  startSettings.setScene(null);
  runtime.questPresentation = new QuestPresentation();
  runtime.questEvents = new EventTarget();
  runtime.questVoice = new QuestVoiceController(runtime.questPresentation,audio,view.assets,
    event=>runtime.questEvents.dispatchEvent(new CustomEvent(event.kind,{detail:event})),
    (detail,code)=>showError(detail,audioErrorMessages[code]??"クエストの音声を再生できませんでした。",code??"QUEST_VOICE_FAILED"));
  const localDataUI = installLocalDataUI(view, {
    stopVoice: () => runtime.questVoice.stop(),
    itemBalances: state => runtime.gameAssets.itemBalances(state),
  });
  const {deletionUI} = localDataUI;
  let presentationSpeed = 1;
  const renderQuestHud = now => {
    const speed = questHud.render(runtime.gameAssets.activeQuestBattleHud(), battleLifecycle.questInputAvailable());
    if (speed === presentationSpeed) return;
    const changed = runtime.questPresentation.changeSpeed(now, speed);
    if (!changed.ok) throw new Error(changed.error);
    presentationSpeed = speed;
  };
  const fieldController = installQuestFieldController(runtime, view);
  const questHud = new QuestBattleHud(document.querySelector("#quest-battle-hud"), option => {
    if (!battleLifecycle.questInputAvailable()) return;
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
    if (!battleLifecycle.questInputAvailable()) return;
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
    battleLifecycle.clearEntryRecovery();
    fieldController.clearDamage();
    fieldController.dispose();
    if (runtime.questBattle?.completed) battleLifecycle.disposeQuestBattle();
    questHud.cancelGestures();
    runtime.questVoice.stop();runtime.questPresentation.clear();deletionUI.setScene(name);
    presentationSpeed = 1;
    startSettings.setScene(name);
    openSettings.hidden = name !== "title";
    if (name !== "title" && assetSettings.open) assetSettings.close();
  };
  let frame = null;
  let disposeForeground = null;
  const battleLifecycle = installQuestBattleLifecycle(runtime, showError, {repairResultScene});
  const tick = () => {
    try {
      const now = performance.now();
      battleLifecycle.tickClock(now);
      renderQuestHud(now);
      runtime.questVoice.tick(now, runtime.questBattle?.waveAwaitingDisplay);
      fieldController.renderFrame();
      battleLifecycle.advance();
    } catch (error) {
      battleLifecycle.hideRetry();
      runtime.questResults?.waveTransition(false);
      battleLifecycle.disposeQuestBattle();
      fieldController.dispose();
      questHud.render(null);
      showError(error, "クエストの演出を続けられませんでした。", "QUEST_PRESENTATION_FAILED");
      return;
    }
    frame=requestAnimationFrame(tick);
  };
  runtime.disposeLocalControllers = () => {
    disposeDisplaySettings();
    disposeForeground?.();
    if (frame !== null) cancelAnimationFrame(frame);
    runtime.questResults?.waveTransition(false);
    battleLifecycle.disposeRetry();
    fieldController.clearDamage();
    fieldController.dispose();
    battleLifecycle.disposeQuestBattle();
    runtime.gameAssets.detachQuestClock();
    questHud.destroy();
    localDataUI.dispose();
    runtime.questVoice.destroy();
    startSettings.setScene(null);
    openSettings.hidden = true;
    if (assetSettings.open) assetSettings.close();
  };
  return {
    deletionUI,
    start() {
      const foreground = !document.hidden;
      runtime.questPresentation.setForeground(foreground);
      runtime.gameAssets.setQuestForeground(foreground);
      runtime.questVoice.setForeground(foreground);
      disposeForeground = installQuestForeground(runtime, audio, {
        cancelGestures: () => questHud.cancelGestures(), showError,
      });
      frame = requestAnimationFrame(tick);
    },
  };
}
