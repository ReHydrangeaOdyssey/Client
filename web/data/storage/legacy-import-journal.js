import {assetPolicy} from "../../shared/io.js";
import {assetImportTransaction} from "./offline-store.js";

export function checkedBatch(batch) {
  const checked = assetPolicy("assetImportBatch", batch);
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

export function pendingImportBatches() {
  return assetImportTransaction(({batches, handle, complete}) => {
    const request = batches.getAll();
    request.onsuccess = handle(() => complete(request.result.map(checkedBatch)));
  });
}
