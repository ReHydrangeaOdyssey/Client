import {boundary} from "../shared/io.js";
import {storageError} from "../shared/user-error.js";
import {assetPreferences, saveAssetPreference} from "./asset-operation-recovery.js";

export function installAssetSettingsUI({
  assetSettings, allowAssetOverwrite, assetSettingsStatus, dictionaryUnverified, message, onUnverified,
}) {
  assetSettings.addEventListener("toggle", async () => {
    if (!assetSettings.open) return;
    allowAssetOverwrite.disabled = true;
    const result = await boundary(assetPreferences);
    if (result.ok) allowAssetOverwrite.checked = result.value.allow_user_asset_override === true;
    else assetSettingsStatus.textContent = storageError(result, "ASSET_SETTINGS_READ_FAILED", "素材の設定を読み込めませんでした。");
    allowAssetOverwrite.disabled = !result.ok;
  });
  allowAssetOverwrite.addEventListener("change", async () => {
    const allow = allowAssetOverwrite.checked;
    if (allow && !window.confirm("上書きした素材は元に戻せません。既存の素材の上書きを許可しますか？")) {
      allowAssetOverwrite.checked = false;
      return;
    }
    allowAssetOverwrite.disabled = true;
    const result = await boundary(() => saveAssetPreference("allow_user_asset_override", allow));
    if (!result.ok) allowAssetOverwrite.checked = !allow;
    assetSettingsStatus.textContent = result.ok ? "保存しました。" :
      storageError(result, "ASSET_SETTINGS_SAVE_FAILED", "素材の設定を保存できませんでした。");
    allowAssetOverwrite.disabled = false;
  });
  dictionaryUnverified.addEventListener("click", async () => {
    if (window.confirm("配布元の SHA-256 と照合しません。辞書の形式と保存先を検証して取得を続けますか？")) {
      dictionaryUnverified.disabled = true;
      const result = await boundary(() => saveAssetPreference("verify_asset_dictionary_sha256", false));
      dictionaryUnverified.disabled = false;
      if (result.ok) void onUnverified();
      else message.textContent = storageError(result, "ASSET_SETTINGS_SAVE_FAILED", "素材の設定を保存できませんでした。");
    }
  });
}
