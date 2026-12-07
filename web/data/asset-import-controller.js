import {appendImportItems, completeImportEnumeration, createImportJob,
  finishImportJob, MAX_BATCH_ITEMS} from "./asset-import-records.js";

export async function importDirectFiles({sourceKind, label, move, entries, excludedCount, signal, place, onResult}) {
  const job = await createImportJob(sourceKind, label, move ? "move" : "copy", "immediate");
  let hasIssues = false;
  try {
    const items = [];
    for (let index = 0; index < entries.length; index += MAX_BATCH_ITEMS) {
      signal.throwIfAborted();
      const sources = entries.slice(index, index + MAX_BATCH_ITEMS).map(entry => entry.source);
      items.push(...await appendImportItems(job.job_id, job.attempt_id, index, sources));
    }
    await completeImportEnumeration(job.job_id, job.attempt_id, items.length, excludedCount);
    for (let index = 0; index < items.length; index += MAX_BATCH_ITEMS) {
      const targets = [];
      for (const item of items.slice(index, index + MAX_BATCH_ITEMS)) {
        signal.throwIfAborted();
        const {source, result} = entries[item.source_index];
        const file = source.openDirect ? source.openDirect() : await source.useFile(file => file);
        if (file.name !== item.original_filename || file.size !== item.size_bytes)
          throw Object.assign(new Error("取込計画後に入力ファイルが変更されました。"),
            {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
        targets.push({item, file, path: "./assets/" + result.paths[0], approvedAt: Date.now()});
      }
      const {outcomes, stopped} = await place(job, targets);
      for (const outcome of outcomes) {
        if (outcome.result === null) continue;
        const target = targets.find(target => target.item.import_id === outcome.importId);
        const {source} = entries[target.item.source_index];
        hasIssues ||= outcome.result !== "new_saved";
        onResult(source, outcome);
      }
      if (stopped) throw stopped;
      signal.throwIfAborted();
      if (outcomes.some(outcome => outcome.result === null))
        throw Object.assign(new Error("直接配置先が計画後に変更されました。"),
          {supportCode: "ASSET_IMPORT_SELECTION_CHANGED"});
    }
    await finishImportJob(job, hasIssues ? "completed_with_issues" : "completed");
  } catch (error) {
    if (error.supportCode !== "ASSET_IMPORT_RECOVERY_REQUIRED") {
      const status = signal.aborted ? "paused"
        : error.name === "QuotaExceededError" ? "storage_failed" : "source_unavailable";
      await finishImportJob(job, status);
    }
    throw error;
  }
}
