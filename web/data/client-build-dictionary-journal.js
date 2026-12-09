import "../build-state.js";
import {allocateLocalId, ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";
import {applyDictionaryObsoleteFiles, dictionaryObsoletePaths} from "./dictionary-staging.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "./asset-writer-state.js";

async function clearJournal(id) {
  await reorsgClientBuildState(state => {
    if (state.dictionaryJournal?.id === id) return {...state, dictionaryJournal:null};
  });
}

export async function archiveBuildDictionary(plan, revision, owner) {
  if (!plan?.obsolete.length) return null;
  const id = await allocateLocalId("operation_id");
  const destinations = await dictionaryObsoletePaths(plan, id, true);
  await reorsgClientBuildState(state => {
    if (state.pending || state.dictionaryJournal) throw new Error("素材辞書の復旧を先に完了してください。");
    return {...state, dictionaryJournal:{id, revision, owner, plan}};
  });
  await trackDestinationWrites(id, destinations, () => applyDictionaryObsoleteFiles(plan, id, "archive"));
  return id;
}

export async function recoverBuildDictionary({locked = false} = {}) {
  if (typeof indexedDB === "undefined") return;
  const restore = async () => {
    const {pending, dictionaryJournal:journal} = await reorsgClientBuildState();
    if (pending || !journal) return;
    await verifyAssetWriterStopped();
    const paths = await dictionaryObsoletePaths(journal.plan, journal.id);
    await trackDestinationWrites(await allocateLocalId("operation_id"), paths,
      () => applyDictionaryObsoleteFiles(journal.plan, journal.id, "restore"));
    await clearJournal(journal.id);
  };
  if (locked) await restore();
  else if ((await reorsgClientBuildState()).dictionaryJournal)
    await withLocks(ASSET_STORAGE_WRITE_LOCKS, restore);
}

export async function verifyBuildDictionary() {
  const {dictionaryJournal:journal} = await reorsgClientBuildState();
  if (!journal) return;
  await verifyAssetWriterStopped();
  await dictionaryObsoletePaths(journal.plan, journal.id);
  await applyDictionaryObsoleteFiles(journal.plan, journal.id, "verify");
}
