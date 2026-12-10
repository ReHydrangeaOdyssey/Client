import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "../data/offline-store.js";
import {readSettingText, writeValidatedSetting} from "../data/settings-file.js";
import {reportError} from "../shared/error-log.js";

const filename = "audio_volumes.json";
const kinds = ["bgm", "se", "voice"];

function parseVolumes(text) {
  const volumes = JSON.parse(text);
  if (!volumes || Object.keys(volumes).length !== kinds.length ||
      kinds.some(kind => !Number.isInteger(volumes[kind]) || volumes[kind] < 0 || volumes[kind] > 100))
    throw new Error("音量設定の形式が不正です。");
  return volumes;
}

export async function readAudioSettings() {
  try {
    const text = await readSettingText(filename);
    if (text === null) return null;
    return parseVolumes(text);
  } catch (exception) {
    reportError("AUDIO_SETTINGS_READ_FAILED", {component:"audio", exception});
    return null;
  }
}

export function installAudioSettings(form, dialog, getAudio) {
  const fieldset = form.querySelector("fieldset");
  const status = form.querySelector('[role="status"]');
  let saving = false;
  let loading = false;
  let audio;
  let saved;
  function restore() {
    for (const kind of kinds) {
      const value = saved?.[kind] ?? 100;
      form.elements.namedItem(kind).value = value;
      audio?.setVolumePercent(kind, value);
    }
  }
  dialog.addEventListener("close", () => { if (!saving && !dialog.open && audio === getAudio()) restore(); });
  form.addEventListener("input", event => {
    const input = event.target;
    if (audio && kinds.includes(input.name)) audio.setVolumePercent(input.name, input.valueAsNumber);
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving || loading) return;
    saving = true;
    fieldset.disabled = true;
    try {
      const pending = Object.fromEntries(kinds.map(kind => [kind, form.elements.namedItem(kind).valueAsNumber]));
      await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => writeValidatedSetting(filename, "audio_volumes.pending.json",
        JSON.stringify(pending), parseVolumes));
      saved = pending;
      status.textContent = "音量を保存しました。";
    } catch (exception) {
      reportError("AUDIO_SETTINGS_WRITE_FAILED", {component:"audio", exception});
      status.textContent = "音量を保存できませんでした。";
    } finally {
      fieldset.disabled = false;
      saving = false;
      if (!dialog.open && audio === getAudio()) restore();
    }
  });
  return {
    get busy() { return saving || loading; },
    async loadSaved(nextAudio) {
      loading = true;
      fieldset.disabled = true;
      try {
        const volumes = await readAudioSettings();
        audio = nextAudio;
        saved = volumes;
        status.textContent = "";
        restore();
      } finally {
        fieldset.disabled = false;
        loading = false;
      }
    },
  };
}
