import {boundary, opfsDirectory, writeFile} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {generation, guardedWrite} from "../data/offline-store.js";

const FILE = "quest_start.json";
const TEMPORARY = "quest_start.pending.json";

function settings(text, strict = false) {
  const result = JSON.parse(rustCore().quest_start_settings(text, strict));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function readQuestStartSettings() {
  try {
    const directory = await opfsDirectory(["settings"]);
    const file = await (await directory.getFileHandle(FILE)).getFile();
    return settings(await file.text());
  } catch (error) {
    if (error.name === "NotFoundError") return settings("");
    throw error;
  }
}

export class QuestStartSettings {
  constructor(panel) {
    this.panel = panel;
    this.form = panel.querySelector("form");
    this.status = panel.querySelector('[role="status"]');
    this.submit = this.form.querySelector("button");
    panel.ontoggle = () => { if (panel.open) void this.load(); };
    this.form.onsubmit = event => {
      event.preventDefault();
      void this.save();
    };
  }

  async load() {
    this.submit.disabled = true;
    this.status.textContent = "";
    const result = await boundary(async () => {
      const epoch = await generation();
      const loaded = await readQuestStartSettings();
      return {epoch, loaded};
    });
    if (!result.ok) { this.status.textContent = result.error; return; }
    this.epoch = result.value.epoch;
    this.form.elements.auto_mode.value = result.value.loaded.auto_mode;
    this.form.elements.speed_multiplier.value = String(result.value.loaded.speed_multiplier);
    this.submit.disabled = false;
  }

  async save() {
    if (this.submit.disabled) return;
    this.submit.disabled = true;
    const candidate = {schema_version:1, auto_mode:this.form.elements.auto_mode.value,
      speed_multiplier:Number(this.form.elements.speed_multiplier.value)};
    const result = await guardedWrite(this.epoch, async () => {
      const text = JSON.stringify(settings(JSON.stringify(candidate), true));
      const directory = await opfsDirectory(["settings"], true);
      await writeFile(directory, TEMPORARY, text);
      const saved = await (await (await directory.getFileHandle(TEMPORARY)).getFile()).text();
      settings(saved, true);
      if (saved !== text) throw new Error("Quest開始設定の読戻しが一致しません。");
      await directory.removeEntry(TEMPORARY);
      await writeFile(directory, FILE, saved);
    });
    this.status.textContent = result?.ok === false ? result.error : "保存しました。";
    this.submit.disabled = false;
  }

  setScene(name) {
    this.panel.hidden = name !== "title";
    if (this.panel.hidden) this.panel.open = false;
  }
}
