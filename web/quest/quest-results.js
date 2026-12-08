import {ok} from "../shared/io.js";

export function installQuestResults(runtime, {enterQuestScene, questSceneTransition, defeatView, rewardView}) {
  let enteringDefeatRetry = false;
  const playConfirmedMotion = motion =>
    motion.ok && motion.value ? runtime.playQuestMovement(motion.value) : motion;
  runtime.questResults = {
    async defeat(choices) {
      const entered = await enterQuestScene("result_quest");
      if (entered.ok) defeatView.show(choices);
      return entered;
    },
    async clear(reward) {
      const entered = await enterQuestScene("result_quest");
      if (entered.ok) rewardView.show(reward);
      return entered;
    },
    async retryScene(continueTransition, stage) {
      enteringDefeatRetry = true;
      try {
        if (runtime.active?.scene === "battle_quest") return ok(runtime.active);
        const entered = continueTransition
          ? await continueTransition("battle_quest", questSceneTransition, stage)
          : await enterQuestScene("battle_quest", stage);
        return entered.ok && entered.value && stage ? {...entered,fieldPrepared:true} : entered;
      }
      finally { enteringDefeatRetry = false; }
    },
    waveTransition: pending => {
      if (pending) runtime.cancelQuestInput();
      const status = document.querySelector("#quest-wave-status");
      status.textContent = pending ? "次の Wave を準備しています。" : "";
      status.hidden = !pending;
    },
    retiredWave: () => runtime.questVoice.retireWave(),
    stopWaveInput: () => runtime.cancelQuestInput(),
    heal: event => {
      const motion = runtime.questPresentation.confirmHeal(event);
      return playConfirmedMotion(motion);
    },
    support: update => {
      const motion = runtime.questPresentation.confirmSupport(update);
      return playConfirmedMotion(motion);
    },
    revive: update => runtime.presentQuestRevival(update),
    revivePending: update => runtime.deferQuestRevivalHp(update),
    statusRelease: (instance, released) => {
      const motion = runtime.questPresentation.confirmStatusRelease(instance, released);
      return playConfirmedMotion(motion);
    },
    poison: hit => runtime.questPresentation.scheduleTurnPoison(hit),
    coverKnockout: instance => runtime.presentQuestKnockout(instance),
    wave: wave => {
      runtime.clearQuestFieldVisuals();
      return runtime.questPresentation.ensureWave(wave);
    },
  };

  return () => enteringDefeatRetry;
}
