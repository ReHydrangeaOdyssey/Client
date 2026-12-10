import {boundary} from "../shared/io.js";
import {readReadyPlacement, readRetryablePayloads, readRetryableSources} from "./asset-import-records.js";
import {chooseWaitingAssets} from "./asset-ready-selection.js";
import {placeWaitingAssetJob} from "./asset-ready-placement.js";
import {importFailure, importPausedMessage} from "./asset-import-errors.js";
import {importPayloadPath} from "./asset-import-payloads.js";
import {LocalDeletion} from "./local-deletion.js";

export async function selectReadyAssets(job, importDialog, importResult, retry = false) {
  const listed = await boundary(async () => {
    if (retry === "source") return readRetryableSources(job.id, job.attemptId);
    if (retry) return readRetryablePayloads(job.id, job.attemptId);
    return (await readReadyPlacement(job.id, job.attemptId)).items;
  });
  if (!listed.ok || !listed.value.length) {
    importResult.hidden = false;
    importResult.textContent = "配置待ちの素材が更新されました。一覧を開き直してください。";
    return null;
  }
  return chooseWaitingAssets(listed.value, importDialog, retry);
}

export async function placeReadyAssets(source, job, selectedIds, {signal, chooseGroup, approveOverwrite, importResult, onProgress, retry}) {
  try {
    const result = await placeWaitingAssetJob(source, job, selectedIds, {
      signal,
      chooseGroup,
      approveOverwrite,
      onProgress,
      retry,
    });
    const outcome = result.complete ? "配置完了" : "確認が必要な項目があります";
    importResult.textContent = `${outcome}\n配置 ${result.placed} 件、配置待ち ${result.waiting} 件、失敗 ${result.failed} 件。`;
    return result;
  } catch (error) {
    importResult.textContent = signal.aborted && error.supportCode !== "ASSET_IMPORT_RECOVERY_REQUIRED"
      ? importPausedMessage
      : importFailure({code:error.supportCode, reason:error.reason, error},
        "ASSET_PLACEMENT_FAILED", "配置待ちの素材を配置できませんでした。");
    return null;
  }
}

export async function previewWaitingAssetDiscard(job, deletion = new LocalDeletion(() => [])) {
  const saved = await readReadyPlacement(job.id, job.attemptId);
  if (!saved.items.length) throw new Error("破棄できる配置待ち素材がありません。");
  const assetPaths = saved.items.map(item => importPayloadPath(item.import_id).slice(2));
  const plan = await deletion.preview({categories:["queued_imports"], assetPaths});
  if (plan.files.length !== assetPaths.length ||
      plan.files.some(({category}) => category !== "queued_imports"))
    throw new Error("破棄対象の配置待ち素材が更新されました。");
  const expected = new Set(saved.items.map(item => item.import_id));
  return {plan, execute:() => deletion.execute(plan, async () => {
    const current = await readReadyPlacement(job.id, job.attemptId);
    if (current.items.length !== expected.size || current.items.some(item => !expected.has(item.import_id)))
      throw new Error("破棄対象の配置待ち素材が更新されました。");
  })};
}
