import {boundary, fail, ok} from "../shared/io.js";

function value(result) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function checkDisplay(result) {
  if (result?.ok === false) value(result);
}

export class QuestBattleController {
  #assets;
  #wave;
  #storage;
  #display;
  #results;
  #busy = false;
  #failure = null;
  #outcome = null;
  #clearShown = false;
  #finished = false;
  #retryPrepared = false;
  #nextWaveSaved = false;
  #finalReward = null;
  #lifecycle = new AbortController();
  #release = null;

  constructor(assets, {wave, storage}, display, results = null) {
    this.#assets = assets;
    this.#wave = wave;
    this.#storage = storage;
    this.#display = display;
    this.#results = results;
  }

  async update({select = true} = {}) {
    if (this.signal.aborted) return ok(null);
    if (this.#failure) return this.#failure;
    if (this.#busy || this.#finished || !this.#assets.questForeground) return ok(null);
    this.#busy = true;
    try {
      if (this.#outcome) return await this.#finish();
      const updated = await boundary(() => this.#advance(select));
      if (this.signal.aborted) return ok(null);
      if (!updated.ok) {
        this.#failure = updated;
        return updated;
      }
      if (this.#outcome) return await this.#finish();
      return updated;
    } finally {
      this.#endWork();
    }
  }

  async retry() {
    if (!this.#canChooseDefeat()) return fail("現在は再挑戦できません。");
    this.#busy = true;
    try {
      const retried = await boundary(async () => {
        if (!this.#retryPrepared) {
          const restored = await this.#assets.retryQuestWave(this.#wave, this.#storage);
          if (!restored.ok) return restored;
          this.#wave.free();
          this.#wave = restored.value;
          this.#retryPrepared = true;
        }
        this.signal.throwIfAborted();
        await this.#display.waitForForeground(this.signal);
        this.signal.throwIfAborted();
        if (this.#results?.wave) value(this.#results.wave(this.#wave));
        const restarted = await this.#display.restart(this.#wave);
        if (restarted?.ok === false) return restarted;
        this.signal.throwIfAborted();
        const activated = this.#assets.activateQuestClock(this.#wave);
        if (!activated.ok) return activated;
        this.#retryPrepared = false;
        this.#outcome = null;
        this.#finished = false;
        return ok(null);
      });
      return retried.ok ? retried.value : retried;
    } finally {
      this.#endWork();
    }
  }

  async declineRetry() {
    if (!this.#canChooseDefeat() || this.#retryPrepared)
      return fail("現在は再挑戦を取り消せません。");
    this.#busy = true;
    try {
      const removed = await this.#assets.abandonDefeatedQuest(this.#wave, this.#storage);
      if (!removed.ok) return removed;
      this.#freeWave();
      this.#outcome = null;
      return ok("abandoned");
    } finally {
      this.#endWork();
    }
  }

  #canChooseDefeat() {
    return !this.signal.aborted && !this.#busy && this.#finished
      && this.#outcome === "defeat" && this.#assets.questForeground;
  }

  get signal() { return this.#lifecycle.signal; }
  get completed() { return this.#finished && this.#outcome !== "defeat"; }
  get canRetryWaveEnd() {
    return !this.#failure && !this.#finished && !this.signal.aborted &&
      (this.#outcome === "next_wave" || this.#outcome === "quest_clear" || this.#outcome === "defeat");
  }

  dispose() {
    if (this.#release) return this.#release;
    this.#release = Promise.resolve().then(() => this.#storage.release());
    this.#lifecycle.abort();
    if (this.#wave) this.#assets.detachQuestClock(this.#wave);
    if (!this.#busy) this.#freeWave();
    return this.#release;
  }

  #endWork() {
    this.#busy = false;
    if (this.signal.aborted) this.#freeWave();
  }

  #freeWave() {
    this.#wave?.free();
    this.#wave = null;
  }

  async #advance(select) {
    const decision = value(JSON.parse(this.#wave.evaluate_wave_end(JSON.stringify(this.#display.readiness()))));
    if (decision === "wait") return null;
    if (decision === "begin_preparation" || decision === "resume_battle") {
      checkDisplay(await this.#display.waveState(decision));
      return null;
    }
    if (decision?.broke_poor_boxes) {
      checkDisplay(await this.#display.poorBoxes(decision.broke_poor_boxes));
      return null;
    }
    if (decision !== "continue") {
      this.#outcome = decision;
      return null;
    }
    if (select) value(this.#assets.selectQuestAction(this.#wave));
    const step = value(this.#assets.beginQuestStep(this.#wave));
    if (!step) return null;
    if (step.kind === "normal") await this.#normal(step);
    else if (step.kind === "ally_skill") {
      await this.#skill(step.skill);
      this.signal.throwIfAborted();
      if (this.#results?.heal) await this.#presentHeals(this.#wave.take_action_heal_display());
    }
    else if (step.kind === "forced_turn") await this.#reactions(step.reactions);
    else throw new Error("Questの行動種別が不正です。");
    if ((step.kind === "normal" || step.kind === "forced_turn") && this.#results?.heal)
      await this.#presentHeals(this.#wave.take_turn_heals());
    return step.kind;
  }

  async #presentHeals(records) {
    for (const heal of JSON.parse(records)) {
      this.signal.throwIfAborted();
      value(await this.#results.heal(heal));
    }
  }

  async #skill(skill) {
    const updates = skill.support_updates ?? [];
    for (const update of updates) {
      if (update.previous_hp === 0 && update.hp > 0) this.#results?.revivePending?.(update);
    }
    checkDisplay(await this.#display.skill(skill));
    if (!this.#assets.questForeground) await this.#display.waitForForeground(this.signal);
    this.signal.throwIfAborted();
    for (const update of updates) {
      if (update.hp <= 0) continue;
      this.signal.throwIfAborted();
      const present = update.previous_hp === 0 ? this.#results?.revive : this.#results?.support;
      if (present) value(await present(update));
    }
  }

  async #normal(step) {
    if (step.enemy_skill) {
      await this.#skill(step.enemy_skill);
    } else {
      const plan = value(this.#assets.prepareQuestNormalTargets(this.#wave));
      let current = true;
      try {
        checkDisplay(await this.#display.normal(step, plan, index => {
          if (!current || this.signal.aborted || !this.#assets.questForeground)
            return fail("現在の攻撃を処理できません。");
          return this.#assets.applyQuestNormalHit(this.#wave, index);
        }));
      } finally {
        current = false;
      }
    }
    this.signal.throwIfAborted();
    await this.#display.waitForForeground(this.signal);
    this.signal.throwIfAborted();
    const {reactions, cover_knockout} = value(JSON.parse(this.#wave.complete_normal_action()));
    if (cover_knockout !== null && this.#results?.coverKnockout)
      value(await this.#results.coverKnockout(cover_knockout));
    this.signal.throwIfAborted();
    if (this.#results?.heal) await this.#presentHeals(this.#wave.take_action_heal_display());
    await this.#reactions(reactions);
  }

  async #reactions(reactions) {
    if (reactions.length === 0) return;
    const pending = reactions.filter(reaction => reaction.wake || reaction.poison);
    const hasWake = pending.some(reaction => reaction.wake);
    const hasPoison = pending.some(reaction => reaction.poison);
    if (hasWake && hasPoison && !this.#display.turnReactions)
      throw new Error("昏睡解除と毒が同時に保留された場合の処理順を確認できません。");
    let current = true;
    const available = () => current && !this.signal.aborted && this.#assets.questForeground;
    const resolve = {
      wake: id => {
        if (!available()) return fail("ターン反応を処理できません。");
        return ok(this.#wave.resolve_turn_wake(id));
      },
      poison: id => {
        if (!available()) return fail("ターン反応を処理できません。");
        const resolved = JSON.parse(this.#wave.resolve_turn_poison(id));
        if (resolved.ok && resolved.value !== null && this.#results?.poison)
          value(this.#results.poison(resolved.value));
        return resolved;
      },
    };
    try {
      if (pending.length && this.#display.turnReactions) {
        const shown = await this.#display.turnReactions(pending, resolve);
        if (shown?.ok === false) value(shown);
      } else {
        const process = hasWake ? resolve.wake : resolve.poison;
        for (const reaction of pending) value(process(reaction.instance_id));
      }
    } finally {
      current = false;
    }
    if (!this.signal.aborted && JSON.parse(this.#wave.battle_view()).turn_reactions_pending)
      throw new Error("未処理のターン反応があります。");
    for (const {instance_id, released_statuses} of reactions) {
      this.signal.throwIfAborted();
      if (released_statuses?.length && this.#results?.statusRelease)
        value(await this.#results.statusRelease(instance_id, released_statuses));
    }
  }

  async #finish() {
    const result = await boundary(async () => {
      if (this.#outcome === "defeat") {
        const choices = {
          retry: () => this.retry(),
          decline: () => this.declineRetry(),
        };
        const shown = await this.#display.defeat?.(choices);
        if (shown?.ok === false) return shown;
        this.signal.throwIfAborted();
        this.#results?.defeat(choices);
        this.#finished = true;
        return ok("defeat");
      }
      if (this.#outcome !== "next_wave" && this.#outcome !== "quest_clear")
        return fail("Questの終了種別が不正です。");
      if (this.#outcome === "next_wave") this.#results?.waveTransition?.(true);
      if (!this.#clearShown) {
        const shown = await this.#display.clear(this.#outcome);
        if (shown?.ok === false) return shown;
        this.signal.throwIfAborted();
        this.#clearShown = true;
      }
      await this.#display.waitForForeground(this.signal);
      this.signal.throwIfAborted();
      const retire = objects => {
        this.signal.throwIfAborted();
        return this.#display.retire(objects);
      };
      if (this.#outcome === "next_wave") {
        if (!this.#nextWaveSaved) {
          this.#assets.detachQuestClock(this.#wave);
          const saved = await this.#assets.advanceQuestWave(this.#wave, this.#storage, retire);
          if (!saved.ok) return saved;
          this.#nextWaveSaved = true;
        }
        this.signal.throwIfAborted();
        if (this.#results?.wave) value(this.#results.wave(this.#wave));
        const restarted = await this.#display.restart(this.#wave);
        if (restarted?.ok === false) return restarted;
        this.signal.throwIfAborted();
        const activated = this.#assets.activateQuestClock(this.#wave);
        if (!activated.ok) return activated;
        this.#nextWaveSaved = false;
        this.#outcome = null;
        this.#clearShown = false;
        this.#results?.waveTransition?.(false);
        return ok("next_wave");
      }
      if (this.#finalReward === null) {
        const saved = await this.#assets.finalizeQuest(this.#wave, this.#storage, retire);
        if (!saved.ok) return saved;
        this.#finalReward = saved.value;
      }
      this.signal.throwIfAborted();
      checkDisplay(await this.#results?.clear?.(this.#finalReward));
      this.signal.throwIfAborted();
      this.#finished = true;
      return ok({kind: "quest_clear", reward: this.#finalReward});
    });
    return result.ok ? result.value : result;
  }
}
