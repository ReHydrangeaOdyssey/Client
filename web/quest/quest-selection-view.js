import {boundary, fail} from "../shared/io.js";

export class QuestSelectionView {
  #visit = null;

  constructor(panel, start, leave, checkRevision, retryDownload) {
    this.panel = panel;
    this.list = panel.querySelector("select");
    this.status = panel.querySelector("[role=status]");
    this.start = panel.querySelector("#offline-quest-start");
    this.back = panel.querySelector("#offline-quest-selection-back");
    this.revision = panel.querySelector("#offline-quest-check-revision");
    this.list.onchange = () => this.#renderSelection();
    this.start.onclick = () => this.startSelected(start);
    this.back.onclick = () => this.#run(leave, "ホームに戻れませんでした。");
    this.revision.onclick = () => {
      if (this.revision.hidden) return;
      return this.#selected()?.readiness.kind === "invalid_published_data"
        ? this.#run(checkRevision, "修正版を確認できませんでした。", false)
        : this.#run(retryDownload, "クエストデータを再ダウンロードできませんでした。", false);
    };
  }

  show(entries, canStart) {
    this.#visit ??= {entries:[], canStart:false, busy:false};
    this.refresh(entries, canStart);
    this.panel.hidden = false;
  }

  refresh(entries, canStart) {
    const visit = this.#visit;
    if (!visit) return;
    const selectedId = this.#selected()?.quest_id;
    visit.entries = entries;
    visit.canStart = canStart;
    const options = entries.map((entry, index) => {
      const option = this.list.ownerDocument.createElement("option");
      option.value = String(index);
      option.textContent = `Quest ${entry.quest_id}`;
      return option;
    });
    this.list.replaceChildren(...options);
    const index = entries.findIndex(entry => entry.quest_id === selectedId);
    if (index >= 0) this.list.selectedIndex = index;
    this.#renderSelection();
  }

  #selected() { return this.#visit?.entries[this.list.selectedIndex]; }

  startSelected(start) {
    const entry = this.#selected();
    if (!this.#visit?.canStart || !entry?.readiness.ok) return fail("開始できるクエストを選んでください。");
    return this.#run(() => start(entry.quest_id), undefined, true, entry.quest_id);
  }

  #renderSelection() {
    const visit = this.#visit;
    if (!visit) return;
    const entry = this.#selected();
    this.list.disabled = visit.busy || !visit.entries.length;
    this.back.disabled = visit.busy;
    this.start.disabled = visit.busy || !visit.canStart || !entry?.readiness.ok;
    const kind = entry?.readiness.kind;
    this.revision.hidden = !["invalid_published_data", "missing", "unavailable", "corrupt"].includes(kind);
    this.revision.textContent = kind === "invalid_published_data" ? "修正版を確認" : "再ダウンロード";
    this.revision.disabled = visit.busy;
    this.status.textContent = !entry ? "利用できるクエストデータがありません。"
      : !entry.readiness.ok ? [entry.readiness.error, entry.readiness.diagnostic].filter(Boolean).join("\n")
        : !visit.canStart ? "この配布にはクエスト戦闘画面の設定がありません。" : "";
  }

  async #run(action, error = "クエストを開始できませんでした。", closeOnSuccess = true, questId = null) {
    const visit = this.#visit;
    if (!visit || visit.busy) return fail("クエスト選択を操作できません。");
    visit.busy = true;
    this.#renderSelection();
    const outcome = await boundary(action);
    const result = outcome.ok ? outcome.value : outcome;
    if (this.#visit !== visit) return result;
    if (result.ok && closeOnSuccess && (questId === null || result.value !== null)) this.close();
    else {
      visit.busy = false;
      const failure = outcome.ok && outcome.value;
      if (questId !== null && failure?.dataType === "game_assets" && !failure.ok) {
        visit.entries = visit.entries.map(entry => entry.quest_id === questId ? {...entry, readiness:failure} : entry);
      }
      this.#renderSelection();
      const message = outcome.ok ? outcome.value.userMessage ?? (outcome.value.ok ? null :
        failure?.dataType === "game_assets" ? failure.error : error) : error;
      if (message) {
        this.status.textContent = closeOnSuccess ? message : [this.status.textContent, message].filter(Boolean).join("\n");
      }
    }
    return result;
  }

  close() {
    this.#visit = null;
    this.panel.hidden = true;
    this.list.replaceChildren();
  }
}
