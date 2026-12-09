import {SceneAssets} from "../scene/scene-assets.js";
import {boundary, ok} from "../shared/io.js";
import {writerStopMessage} from "./asset-import-errors.js";
import {recoverAssetOperations} from "./asset-operation-recovery.js";

export async function prepareStartupLocalAssets(onRepair, {readOnly = false} = {}) {
  const assets = new SceneAssets();
  if (readOnly) return ok(assets);
  const recovery = await boundary(() => recoverAssetOperations(assets));
  const needsRepair = ["committed_missing", "committed_hash_mismatch"].includes(recovery.reason);
  if (needsRepair) onRepair(assets);
  if (recovery.reason === "writer_stop_unconfirmed") return {...recovery,
    startupCode: recovery.reason, startupMessage: writerStopMessage};
  if (needsRepair) return {...recovery, startupCode: recovery.code,
    startupMessage: "保存した素材を修復する必要があります。"};
  if (!recovery.ok) return {...recovery,
    startupCode: "LOCAL_ASSET_RECOVERY_FAILED",
    startupMessage: "ブラウザーに保存した素材の状態を確認できませんでした。ページを再読み込みしてください。"};
  return ok(assets);
}
