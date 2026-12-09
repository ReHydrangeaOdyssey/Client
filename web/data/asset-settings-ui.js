import {boundary} from "../shared/io.js";
import {storageError} from "../shared/user-error.js";
import {assetPreferences, saveAssetPreference} from "./asset-preferences.js";
import {readDictionaryPolicy, saveDictionaryUpdatePreference} from "./dictionary-update-policy.js";

export function installAssetSettingsUI({
  allowAssetOverwrite, assetSettingsStatus, allowDictionaryUpdate, operatorStatus,
}) {
  let writes = 0;
  async function save(write) {
    writes++;
    try {
      return await boundary(write);
    } finally {
      writes--;
    }
  }
  allowAssetOverwrite.addEventListener("change", async () => {
    const allow = allowAssetOverwrite.checked;
    if (allow && !window.confirm("上書きした素材は元に戻せません。既存の素材の上書きを許可しますか？")) {
      allowAssetOverwrite.checked = false;
      return;
    }
    allowAssetOverwrite.disabled = true;
    const result = await save(() => saveAssetPreference("allow_user_asset_override", allow));
    if (!result.ok) allowAssetOverwrite.checked = !allow;
    assetSettingsStatus.textContent = result.ok ? "保存しました。" :
      storageError(result, "ASSET_SETTINGS_SAVE_FAILED", "素材の設定を保存できませんでした。");
    allowAssetOverwrite.disabled = false;
  });
  allowDictionaryUpdate.addEventListener("change", async () => {
    const automatic = allowDictionaryUpdate.checked;
    allowDictionaryUpdate.disabled = true;
    const saved = await save(() => saveDictionaryUpdatePreference(automatic));
    if (!saved.ok) allowDictionaryUpdate.checked = !automatic;
    assetSettingsStatus.textContent = saved.ok ? "保存しました。" :
      storageError(saved, "ASSET_SETTINGS_SAVE_FAILED", "素材辞書の設定を保存できませんでした。");
    allowDictionaryUpdate.disabled = false;
  });
  async function load() {
    allowAssetOverwrite.disabled = allowDictionaryUpdate.disabled = true;
    const [preferences, policy] = await Promise.all([boundary(assetPreferences), boundary(readDictionaryPolicy)]);
    if (preferences.ok) allowAssetOverwrite.checked = preferences.value.allow_user_asset_override === true;
    else assetSettingsStatus.textContent = storageError(preferences, "ASSET_SETTINGS_READ_FAILED", "素材の設定を読み込めませんでした。");
    if (policy.ok) {
      allowDictionaryUpdate.checked = policy.value.automatic;
      operatorStatus.textContent = policy.value.operator === null ? "運営の辞書更新設定は未確認です。"
        : policy.value.operator ? "運営の辞書更新設定：許可" : "運営の辞書更新設定：停止";
    } else {
      operatorStatus.textContent = storageError(policy, "ASSET_SETTINGS_READ_FAILED", "素材辞書の設定を読み込めませんでした。");
    }
    allowAssetOverwrite.disabled = !preferences.ok;
    allowDictionaryUpdate.disabled = !policy.ok;
  }
  return {load, get busy() { return writes > 0; }};
}
