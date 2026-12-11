import {fail, ok} from "../../shared/io.js";
import {QUEST_RUN_LOCK} from "../../data/storage/offline-store.js";

export async function acquireQuestRunLock(createStorage) {
  if (!navigator.locks)
    return {...fail("このブラウザーではQuestの排他保存を利用できません"), code:"STORAGE_LOCK_UNAVAILABLE"};
  return new Promise(resolve => {
    const request = navigator.locks.request(QUEST_RUN_LOCK, {mode: "exclusive", ifAvailable: true},
      async lock => {
        if (!lock) {
          resolve({...fail("別のタブでQuestを実行中です"), code:"STORAGE_BUSY"});
          return;
        }
        let release;
        let held = true;
        const done = new Promise(end => { release = end; });
        let pending = 0;
        let closing = false;
        const lease = {
          async perform(work) {
            if (!held || closing) return fail("Questの実行権がありません");
            pending++;
            try { return await work(); }
            finally { pending--; if (closing && pending === 0) release(); }
          },
          release() {
            closing = true;
            if (pending === 0) release();
            return request;
          },
        };
        resolve(ok(await createStorage(lease)));
        await done;
        held = false;
      });
    request.catch(exception => resolve({...fail(exception.message),
      code:"QUEST_LEASE_ACQUIRE_FAILED", exception}));
  });
}
