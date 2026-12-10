import {placeReadyImports} from "./asset-import-controller.js";
import {withAssetImportJob} from "./asset-operation-recovery.js";
import {generation as deletionGeneration} from "./offline-store.js";

export async function placeWaitingAssetJob(sceneAssets, job, selectedIds, {signal, chooseGroup, approveOverwrite, onProgress}) {
  let failed = 0;
  const result = await withAssetImportJob(sceneAssets, await deletionGeneration(), signal,
    (_importFile, _plan, _preflight, place, readyPlan) => placeReadyImports({
      id: job.id, attemptId: job.attemptId, selectedIds, signal, readyPlan, place,
      chooseGroup, approveOverwrite, onProgress,
      onResult(_source, outcome) {
        if (outcome.result === "failed") failed++;
      },
    }));
  return {...result, failed};
}
