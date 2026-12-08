import {boundary, fail, ok} from "../shared/io.js";
import {audioErrorMessages} from "../data/game-data-diagnostics.js";
import {QuestStartSettings} from "./quest-start-settings.js";
import {QuestPresentation} from "./quest-presentation.js";
import {QuestBattleHud} from "./quest-battle-hud.js";
import {QuestFieldVisuals} from "./quest-field-visuals.js";
import {presentNormalAction, presentNormalMotion} from "./quest-normal-motion.js";
import {startNormalEffect} from "./quest-effect.js";
import {QuestBattleController} from "./quest-battle-controller.js";
import {QuestVoiceController} from "./quest-voice.js";
import {installLocalDataUI} from "../data/local-data-ui.js";

export function installLocalControllers(runtime, view, audio, showError, {assetAddTitle, assetSettings}) {
  const startSettings = new QuestStartSettings(document.querySelector("#quest-start-settings"));
  startSettings.setScene(null);
  runtime.questPresentation = new QuestPresentation();
  runtime.questEvents = new EventTarget();
  runtime.questVoice = new QuestVoiceController(runtime.questPresentation,audio,view.assets,
    event=>runtime.questEvents.dispatchEvent(new CustomEvent(event.kind,{detail:event})),
    (detail,code)=>showError(detail,audioErrorMessages[code]??"クエストの音声を再生できませんでした。",code??"QUEST_VOICE_FAILED"));
  const lifecycle = new AbortController();
  let foregroundSerial=0;
  const foreground = async value => {
    const serial=++foregroundSerial;
    runtime.gameAssets.setQuestForeground(value);
    runtime.questPresentation.setForeground(value);
    if (!value) {
      questHud.cancelGestures();
      runtime.questVoice.setForeground(false);
    }
    try{await audio.setForeground(value);}catch(error){showError(error,"音声を再生できませんでした。","AUDIO_PLAYBACK_FAILED");}
    if(serial===foregroundSerial)runtime.questVoice.setForeground(value);
  };
  let pagePresent = true;
  document.addEventListener("visibilitychange", () => foreground(pagePresent && !document.hidden),{signal:lifecycle.signal});
  window.addEventListener("pagehide", () => {
    pagePresent = false;
    foreground(false);
  },{signal:lifecycle.signal});
  window.addEventListener("pageshow", () => {
    pagePresent = true;
    foreground(!document.hidden);
  },{signal:lifecycle.signal});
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
  runtime.presentQuestField = (scene, actors, layout, localNodes) =>
    runtime.questPresentation.renderField(view, scene, actors, layout, localNodes);
  let questField = null;
  runtime.questFieldActor = instance => questField?.actor(instance);
  runtime.prepareNormalAttackEffect = async (actor, motion, movement, start) => {
    const field = questField;
    const battle = runtime.questBattle;
    const current = () => Boolean(field && questField === field && battle && runtime.questBattle === battle &&
      !battle.signal.aborted && runtime.questPresentation.movementCurrent(movement));
    if (!current()) return fail("Questの演出先が更新されました。");
    const selection = runtime.gameAssets.questAttackEffect(field.questId, actor.id, actor.ally, {
      hasTarget:false,bossType:motion.bossType,trayType:motion.trayType,side:actor.ally ? "RIGHT" : "LEFT",
    });
    const prepared = await startNormalEffect({selection,current,start,load:name => view.assets.attackEffect(name)});
    return prepared.ok ? ok({type:motion.type,...prepared.value}) : prepared;
  };
  let fieldRequest = 0;
  let questDamage = null;
  runtime.bindQuestDamagePresentation = handler => {
    if (!view.current || typeof handler !== "function") return fail("Questの被弾表示先が見つかりません。");
    const binding = {scene:view.current, handler};
    questDamage = binding;
    return ok(() => {
      if (questDamage === binding) questDamage = null;
    });
  };
  const disposeQuestField = () => {
    fieldRequest++;
    questField?.destroy();
    questField = null;
  };
  runtime.clearQuestFieldVisuals = disposeQuestField;
  runtime.presentQuestRetirement = ids => questField
    ? questField.retire(ids, runtime.questBattle?.signal) : Promise.resolve(ok(null));
  runtime.playQuestMovement = movement => questField
    ? questField.playMovement(movement) : Promise.resolve(fail("Questの描画先が見つかりません。"));
  runtime.presentQuestDamage = record => {
    if (!questField) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return questField.presentDamage(record);
  };
  runtime.presentQuestKnockout = instance => {
    if (!questField) return fail("Questの描画先が見つかりません。");
    const motion = runtime.questPresentation.confirmKnockout(instance);
    return motion.ok && motion.value ? questField.playMovement(motion.value) : motion;
  };
  runtime.presentQuestRevival = update => questField
    ? questField.presentRevival(update) : fail("Questの描画先が見つかりません。");
  const nextQuestFrame = signal => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let pending;
    const cancel = () => {
      cancelAnimationFrame(pending);
      reject(signal.reason);
    };
    const check = () => {
      if (!runtime.gameAssets.questForeground) {
        pending = requestAnimationFrame(check);
        return;
      }
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    signal.addEventListener("abort", cancel, {once:true});
    pending = requestAnimationFrame(check);
  });
  runtime.waitForQuestForeground = async signal => {
    signal.throwIfAborted();
    while (!runtime.gameAssets.questForeground) await nextQuestFrame(signal);
  };
  runtime.presentQuestNormalMotion = (actor, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalMotion(runtime.questPresentation, questField, actor, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.presentQuestNormalAction = (actor, plan, applyHit, options, callbacks) => {
    if (!questField || !runtime.questBattle) return Promise.resolve(fail("Questの描画先が見つかりません。"));
    return presentNormalAction(runtime.questPresentation, questField, actor, plan, applyHit, options, {
      ...callbacks, nextFrame:nextQuestFrame, signal:runtime.questBattle.signal,
    });
  };
  runtime.scheduleQuestSkillHits = (skill, movements) => {
    if (!questField || !runtime.questBattle || runtime.questBattle.signal.aborted)
      return fail("Questの演出先が見つかりません。");
    return runtime.questPresentation.scheduleSkillHits(skill.hits, movements);
  };
  runtime.prepareQuestFieldVisuals = async (wave, layout, fallbackNode, allyOrientation) => {
    const scene = view.current;
    if (!scene) return fail("Questの描画先が見つかりません。");
    const request = ++fieldRequest;
    const current = () => view.current === scene && request === fieldRequest;
    const prepared = await runtime.stageQuestField(wave, scene, current, layout, fallbackNode, allyOrientation);
    if (!prepared.ok) return prepared;
    let published = false;
    try {
      if (!current()) return fail("Questの描画先が更新されました。");
      const drawn = view.setQuestField(scene, layout.layer, prepared.value.nodes);
      if (!drawn.ok) return drawn;
      prepared.value.publish();
      published = true;
      return ok(null);
    } finally {
      if (!published) prepared.value.dispose();
    }
  };
  runtime.stageQuestField = async (wave, target, current, layout, fallbackNode, allyOrientation, sceneEntry = false) => {
    if (!Number.isSafeInteger(layout.layer) || layout.layer < 0)
      return fail("Questの描画レイヤーが不正です。");
    const presentation = new QuestPresentation();
    const field = new QuestFieldVisuals(view, target, presentation, runtime.gameAssets,
      layout, fallbackNode, allyOrientation);
    const dispose = () => {
      try { field.destroy(); }
      finally { presentation.dispose(); }
    };
    let ready = false;
    try {
      const prepared = await field.prepare(wave.quest_id(), wave, current);
      if (!prepared.ok) return prepared;
      const nodes = field.initialNodes();
      if (!nodes.ok) return nodes;
      if (sceneEntry) target.questField = {layer:layout.layer, nodes:nodes.value};
      ready = true;
      return ok({
        dispose,
        nodes:nodes.value,
        publish() {
          if (sceneEntry) delete target.questField;
          questField?.destroy(false);
          runtime.questPresentation.adopt(presentation);
          field.presentation = runtime.questPresentation;
          runtime.questPresentation.setForeground(!document.hidden);
          questField = field;
        },
      });
    } finally {
      if (!ready) dispose();
    }
  };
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
      if (questField && runtime.gameAssets.questForeground)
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
    questDamage = null;
    disposeQuestField();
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
      if (questField && runtime.gameAssets.questForeground) {
        const drawn = questField.render(runtime.questPresentation.elapsedSeconds());
        if (!drawn.ok) throw new Error(drawn.error);
      }
      const damageHandler = questDamage && questDamage.scene === view.current ? questDamage.handler : null;
      if ((questField || damageHandler) && runtime.gameAssets.questForeground) {
        const ready = runtime.questPresentation.takeBattleDamage();
        if (!ready.ok) throw new Error(ready.error);
        if (ready.value.length) {
          if (damageHandler) damageHandler(ready.value);
          else questField?.presentDamageBatch(ready.value);
        }
      }
      const battle = runtime.questBattle;
      if (battle && updatingBattle !== battle && failedBattle !== battle && runtime.gameAssets.questForeground)
        advanceBattle(battle);
    } catch (error) {
      waveRetry.hidden = true;
      runtime.questResults?.waveTransition(false);
      disposeQuestBattle();
      disposeQuestField();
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
    questDamage = null;
    disposeQuestField();
    disposeQuestBattle();
    runtime.gameAssets.detachQuestClock();
    questHud.destroy();
    cancelAnimationFrame(frame);
    lifecycle.abort();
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
