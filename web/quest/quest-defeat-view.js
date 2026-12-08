import {boundary} from "../shared/io.js";
import {storageError} from "../shared/user-error.js";

export class QuestDefeatView {
  #choice = null;
  #busy = false;
  #deleted = false;

  constructor(panel, leave) {
    this.panel = panel;
    this.leave = leave;
    this.status = panel.querySelector("[role=status]");
    this.retry = panel.querySelector("#offline-quest-defeat-retry");
    this.decline = panel.querySelector("#offline-quest-defeat-decline");
    this.retry.onclick = () => this.#choose(true);
    this.decline.onclick = () => this.#choose(false);
  }

  show(choices) {
    this.#choice = choices;
    this.#busy = false;
    this.#deleted = false;
    this.panel.hidden = choices === null;
    this.status.textContent = "";
    this.retry.disabled = this.decline.disabled = false;
  }

  async #choose(retry) {
    const choices = this.#choice;
    if (!choices || this.#busy) return;
    this.#busy = true;
    this.retry.disabled = this.decline.disabled = true;
    const attempt = await boundary(async () => {
      if (retry) return choices.retry();
      if (!this.#deleted) {
        const abandoned = await choices.decline();
        if (!abandoned.ok) return abandoned;
        if (this.#choice !== choices) return abandoned;
        this.#deleted = true;
      }
      return this.leave();
    });
    if (this.#choice !== choices) return;
    const result = attempt.ok ? attempt.value : attempt;
    if (result.ok) this.show(null);
    else {
      this.panel.hidden = false;
      this.status.textContent = result.code === "QUEST_START_REWARD_CAPACITY"
        ? storageError(result, result.code, result.error, result.capacity)
        : storageError(result, "QUEST_DEFEAT_ACTION_FAILED",
          retry ? "再挑戦を開始できませんでした。" : "ホームに戻る処理を完了できませんでした。");
      this.#busy = false;
      this.retry.disabled = this.#deleted;
      this.decline.disabled = false;
    }
  }

  destroy() {
    this.show(null);
    this.retry.onclick = this.decline.onclick = null;
  }
}
