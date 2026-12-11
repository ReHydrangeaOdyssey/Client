import {SceneAssets} from "../../scene/scene-assets.js";
import {boundary, ok} from "../../shared/io.js";

export async function prepareStartupLocalAssets() {
  const checked = await boundary(() => navigator.storage.getDirectory());
  if (!checked.ok) return {...checked,
    startupCode:"LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage:"ブラウザーの保存領域を開けませんでした。ページを再読み込みしてください。"};
  return ok(new SceneAssets());
}
