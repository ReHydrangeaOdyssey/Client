import {boundary} from "../../shared/io.js";
import {storageError} from "../../shared/user-error.js";
import {readDictionaryPolicy, saveDictionaryUpdatePreference} from "./dictionary-update-policy.js";
import {generation} from "../storage/offline-store.js";

export function installDictionarySettingsUI({
  assetSettingsStatus, allowDictionaryUpdate, operatorStatus,
}) {
  let writes = 0;
  let epoch;
  async function save(write) {
    writes++;
    try {
      const result = await boundary(write);
      return result.ok ? result.value : result;
    } finally {
      writes--;
    }
  }
  allowDictionaryUpdate.addEventListener("change", async () => {
    if (epoch === undefined || writes > 0) return;
    const automatic = allowDictionaryUpdate.checked;
    allowDictionaryUpdate.disabled = true;
    const saved = await save(() => saveDictionaryUpdatePreference(automatic, epoch));
    if (!saved.ok) allowDictionaryUpdate.checked = !automatic;
    assetSettingsStatus.textContent = saved.ok ? "保存しました。" :
      storageError(saved, "ASSET_SETTINGS_SAVE_FAILED", "素材辞書の設定を保存できませんでした。");
    allowDictionaryUpdate.disabled = epoch === undefined;
  });
  async function load() {
    allowDictionaryUpdate.disabled = true;
    epoch = undefined;
    const policy = await boundary(async () => {
      const opened = await generation();
      return {opened, ...await readDictionaryPolicy()};
    });
    if (policy.ok) {
      epoch = policy.value.opened;
      allowDictionaryUpdate.checked = policy.value.automatic;
      operatorStatus.textContent = policy.value.operator === null ? "運営の辞書更新設定は未確認です。"
        : policy.value.operator ? "運営の辞書更新設定：許可" : "運営の辞書更新設定：停止";
    } else {
      operatorStatus.textContent = storageError(policy, "ASSET_SETTINGS_READ_FAILED", "素材辞書の設定を読み込めませんでした。");
    }
    allowDictionaryUpdate.disabled = !policy.ok;
  }
  return {load, get busy() { return writes > 0; }};
}
