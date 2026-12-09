import init, * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";
import {boundary, fail} from "../shared/io.js";
import {offlineTransaction, withLocks} from "./offline-store.js";
import {discardUnavailableCheckpoint, readQuestRecovery, updateQuestReward} from "../quest/quest-storage.js";

export async function openBootstrapQuestRecovery({id, hash}) {
  await init();
  setRustCore(wasm);
  return {
    inspect:() => recover(readQuestRecovery),
    discard:(digest, kind) => recover(() => discardUnavailableCheckpoint(digest, kind)),
    reward:(runId, acknowledge) => recover(() => updateQuestReward(runId, acknowledge)),
  };

  async function recover(work) {
    const result = await boundary(() => withLocks(["reorsg-client-build-check"], async () => {
      const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
      if (active?.id !== id || active.manifestHash !== hash || pending || preparing || dictionaryJournal)
        return fail("使用中のBuildが変更されたか、更新処理中です。");
      const saved = await boundary(() => offlineTransaction((_state, control) => ({answer:control}),
        false, {existingOnly:true}));
      if (!saved.ok || saved.value.pending)
        return fail("保存データの形式または削除状態を確認できません。保存データは保持されています。");
      return work();
    }));
    return result.ok ? result.value : fail(result.error);
  }
}
