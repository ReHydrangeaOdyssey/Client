import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";

import {rustCore} from "../shared/rust-core.js";

const DB_NAME = "reorsg-offline";
const STORE = "quest";
const ROOT_KEY = "state";
function reduce(state, operation, ...args) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state), operation, JSON.stringify(args)));
  if (!result.ok) return result;
  Object.assign(state, result.value.state);
  return ok(result.value.answer);
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("別のタブで保存データを使用しています"));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

async function transaction(change, mode = "readwrite") {
  const result = await boundary(async () => {
    const db = await openDatabase();
    return new Promise(resolve => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      const request = store.get(ROOT_KEY);
      let answer = fail("保存処理に失敗しました");
      request.onsuccess = () => {
        const state = request.result === undefined ? {
          next_run_id: 1, offline_balance_revision: 0, balances: {}, results: {},
        } : request.result;
        try {
          if(state === null)throw new Error("Invalid saved offline state");
          answer = change(state);
          if (!answer.ok) { tx.abort(); return; }
          if (mode === "readwrite") store.put(state, ROOT_KEY);
        } catch (error) {
          answer = fail(error.message);
          tx.abort();
        }
      };
      tx.oncomplete = () => { db.close(); resolve(answer); };
      tx.onabort = () => { db.close(); resolve(answer.ok ? fail(tx.error?.message ?? "保存が中断されました") : answer); };
      tx.onerror = () => { answer = fail(tx.error?.message ?? "保存処理に失敗しました"); };
    });
  });
  return result.ok ? result.value : result;
}

export async function acquireQuestLease() {
  if (!navigator.locks) return fail("このブラウザーではQuestの排他保存を利用できません");
  return new Promise(resolve => {
    const request = navigator.locks.request("reorsg-quest-run", {mode: "exclusive", ifAvailable: true},
      async lock => {
        if (!lock) { resolve(fail("別のタブでQuestを実行中です")); return; }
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
          release() { closing = true; if (pending === 0) release(); },
        };
        resolve(ok(new QuestStorage(lease)));
        await done;
        held = false;
      });
    request.catch(error => resolve(fail(error.message)));
  });
}

class QuestStorage {
  #lease;
  #busy = false;
  constructor(lease) { this.#lease = lease; }
  release() { this.#lease.release(); }
  async #exclusive(work) {
    if (this.#busy) return fail("Questの保存処理中です");
    this.#busy = true;
    try {
      const result = await boundary(() => this.#lease.perform(work));
      return result.ok ? result.value : result;
    }
    finally { this.#busy = false; }
  }
  allocateRun() { return this.#exclusive(() => transaction(state => reduce(state, "allocateRun"))); }
  results() { return this.#exclusive(() => transaction(state => reduce(state, "results"), "readonly")); }
  finalize(runId, questId, fixedRewards, drops) {
    return this.#exclusive(() => transaction(state => reduce(state, "finalize", runId, questId, fixedRewards, drops)));
  }
  receive(runId) { return this.#exclusive(() => transaction(state => reduce(state, "receive", runId))); }
  acknowledge(runId) { return this.#exclusive(() => transaction(state => reduce(state, "acknowledge", runId))); }
  readCheckpoint() {
    return this.#exclusive(async () => {
      const result = await boundary(async () => {
        const directory = await opfsDirectory([".cache"]);
        const handle = await directory.getFileHandle("quest.json");
        return (await handle.getFile()).text();
      });
      return result;
    });
  }
  recoveryState() {
    return this.#exclusive(async () => {
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const pending = reduce(state.value, "pendingReward");
      if (!pending.ok || pending.value !== null) return pending;
      let text;
      try {
        const directory = await opfsDirectory([".cache"]);
        text = await (await (await directory.getFileHandle("quest.json")).getFile()).text();
      } catch (error) {
        if (error.name === "NotFoundError") return ok({kind: "home"});
        return fail(error.message);
      }
      const recovered = reduce(state.value, "recovery", text);
      return recovered.ok ? recovered : {...recovered, kind:"corrupt"};
    });
  }
  saveCheckpoint(text, validate) {
    return this.#exclusive(async () => {
      const validated = validate(text);
      if (!validated.ok) return validated;
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const permitted = reduce(state.value, "canSave", text);
      if (!permitted.ok) return permitted;
      const result = await boundary(async () => {
        const directory = await opfsDirectory([".cache"], true);
        await writeFile(directory, "quest.pending.json", text);
        const handle = await directory.getFileHandle("quest.pending.json");
        const saved = await (await handle.getFile()).text();
        const checked = validate(saved);
        if (!checked.ok || saved !== text) return fail("再開データの保存検証に失敗しました");
        // createWritable keeps the prior committed file until close succeeds.
        await writeFile(directory, "quest.json", saved);
        const committed = await (await (await directory.getFileHandle("quest.json")).getFile()).text();
        if (committed !== saved || !validate(committed).ok) return fail("再開データの読戻し検証に失敗しました");
        return ok(null);
      });
      return result.ok ? result.value : result;
    });
  }
  deleteCheckpoint(expectedRunId, explicitlyDeclined = false) {
    return this.#exclusive(async () => {
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const permitted = reduce(state.value, "canDelete", expectedRunId, explicitlyDeclined);
      if (!permitted.ok) return permitted;
      const removed = await boundary(async () => {
        const directory = await opfsDirectory([".cache"]);
        const handle = await directory.getFileHandle("quest.json");
        const matches = reduce(state.value, "matchesCheckpoint", await (await handle.getFile()).text(), expectedRunId);
        if (!matches.ok) return matches;
        await directory.removeEntry("quest.json");
        return ok(null);
      });
      return removed.ok ? removed.value : removed;
    });
  }
}
