import {boundary} from "../shared/io.js";

export class QuestSelectionView {
  #visit = null;

  constructor(panel, start, leave) {
    this.panel = panel;
    this.list = panel.querySelector("select");
    this.status = panel.querySelector("[role=status]");
    this.start = panel.querySelector("#offline-quest-start");
    this.back = panel.querySelector("#offline-quest-selection-back");
    this.list.onchange = () => this.#renderSelection();
    this.start.onclick = () => {
      const entry = this.#selected();
      if (!this.#visit?.canStart || !entry?.readiness.ok) return;
      return this.#run(() => start(entry.quest_id));
    };
    this.back.onclick = () => this.#run(leave, "ホームに戻れませんでした。");
  }

  show(entries, canStart) {
    this.#visit = {entries, canStart, busy:false};
    const options = entries.map((entry, index) => {
      const option = this.list.ownerDocument.createElement("option");
      option.value = String(index);
      option.textContent = `Quest ${entry.quest_id}`;
      return option;
    });
    this.list.replaceChildren(...options);
    this.panel.hidden = false;
    this.#renderSelection();
  }

  #selected() { return this.#visit?.entries[this.list.selectedIndex]; }

  #renderSelection() {
    const visit = this.#visit;
    if (!visit) return;
    const entry = this.#selected();
    this.list.disabled = visit.busy || !visit.entries.length;
    this.back.disabled = visit.busy;
    this.start.disabled = visit.busy || !visit.canStart || !entry?.readiness.ok;
    this.status.textContent = !entry ? "利用できるクエストデータがありません。"
      : !entry.readiness.ok ? entry.readiness.error
        : !visit.canStart ? "戦闘画面を準備できません。" : "";
  }

  async #run(action, error = "クエストを開始できませんでした。") {
    const visit = this.#visit;
    if (!visit || visit.busy) return;
    visit.busy = true;
    this.#renderSelection();
    const outcome = await boundary(action);
    if (this.#visit !== visit) return;
    if (outcome.ok && outcome.value.ok) this.close();
    else {
      visit.busy = false;
      this.#renderSelection();
      this.status.textContent = outcome.ok ? outcome.value.userMessage ?? error : error;
    }
  }

  close() {
    this.#visit = null;
    this.panel.hidden = true;
    this.list.replaceChildren();
  }
}
