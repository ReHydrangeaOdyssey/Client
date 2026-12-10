import {assetPolicy, boundary, digest, fail, ok, opfsDirectory, writeFile} from "../../shared/io.js";

import {rustCore} from "../../shared/rust-core.js";

import {ASSET_STORAGE_WRITE_LOCKS, offlineTransaction,deletionPolicy,generation,guardedWrite} from "../../data/storage/offline-store.js";

const checkpointDecoder = new TextDecoder("utf-8", {fatal:true});
const checkpointName = "quest.json";
const checkpointBackup = "quest.previous.json";
const checkpointWriteJournal = "quest.write.json";
const expiredCheckpointWrite = "クエストの開始操作が更新されました。";
export const QUEST_CHECKPOINT_WRITE_PATH = ".cache/" + checkpointWriteJournal;

function checkpointRecoveryFailure(failure, stage, name = checkpointName) {
  return Object.assign(failure, {code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", path:"./.cache/" + name,
    logContext:{...failure.logContext, stage}});
}

async function readCheckpointText(file) {
  return checkpointDecoder.decode(await file.arrayBuffer());
}

async function readCheckpointBytes(directory, name) {
  const handle = await directory.getFileHandle(name);
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

async function checkpointBytesMatch(directory, name, expected) {
  const bytes = await readCheckpointBytes(directory, name);
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]);
}

async function optionalCheckpointBytes(directory, name) {
  let handle;
  try {
    handle = await directory.getFileHandle(name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

async function finishCheckpointWrite(directory, hasBackup) {
  // Removing the journal first leaves an inert backup if cleanup is interrupted.
  await directory.removeEntry(checkpointWriteJournal);
  if (hasBackup) {
    try {
      await directory.removeEntry(checkpointBackup);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
}

async function recoverCheckpointWrite(directory) {
  const diagnosed = await boundary(async () => {
    const marker = await optionalCheckpointBytes(directory, checkpointWriteJournal);
    if (!marker) return ok(null);
    const current = await optionalCheckpointBytes(directory, checkpointName);
    const currentHash = current && await digest(current);
    const recovery = assetPolicy("questCheckpointWriteRecovery", checkpointDecoder.decode(marker), currentHash);
    if (!recovery.ok) throw new Error("再開データの中断記録が不正です。");
    const {action, previous_sha256:previous} = recovery.value;
    if (action === "preserve") return {...fail("中断した書込みと再開データが一致しません。"),
      code:"QUEST_CHECKPOINT_RECOVERY_REQUIRED", kind:"corrupt", checkpointDigest:currentHash};
    if (action === "restore") {
      const backup = await readCheckpointBytes(directory, checkpointBackup);
      if (await digest(backup) !== previous) throw new Error("退避した再開データのSHA-256が一致しません。");
      await writeFile(directory, checkpointName, backup);
      if (!await checkpointBytesMatch(directory, checkpointName, backup))
        throw new Error("復元した再開データの読戻しに失敗しました。");
    }
    if (action === "discard_empty") await directory.removeEntry(checkpointName);
    await finishCheckpointWrite(directory, previous !== null);
    return ok(null);
  });
  return diagnosed.ok ? diagnosed.value : checkpointRecoveryFailure(diagnosed, "recover_checkpoint", checkpointWriteJournal);
}

function reduce(state, operation, ...args) {
  const result = JSON.parse(rustCore().quest_storage(JSON.stringify(state), operation, JSON.stringify(args)));
  if (!result.ok) return result;
  const capacity = result.value.capacity_failure;
  if (capacity) {
    const {reason, id, additional_capacity} = capacity;
    const label = reason === "item_limit" ? `Item ID ${id}` : `Character ID ${id} の Episode Pt`;
    const message = reason === "revision_limit" ? "報酬の保存世代が上限に達しています。"
      : `${label} の報酬容量が不足しています。必要な追加容量は ${additional_capacity} です。`;
    return {...fail(message), code:"QUEST_START_REWARD_CAPACITY", capacity};
  }
  Object.assign(state, result.value.state);
  return ok(result.value.answer);
}

async function transaction(change, mode = "readwrite") {
  const result=await boundary(()=>offlineTransaction((state,control)=>{
    deletionPolicy("guard",control,null);
    if(state==null||state.initialized!==true)throw new Error("Offline economy is uninitialized or invalid");
    const answer=change(state);
    if (["QUEST_START_REWARD_CAPACITY", "QUEST_REWARD_PLAN_CHANGED", "QUEST_REWARD_READ_ONLY_RECOVERY",
      "QUEST_REWARD_ACTION_EXPIRED"].includes(answer.code))
      return {answer};
    if(!answer.ok)throw new Error(answer.error);
    return {state,answer};
  },mode==="readwrite"));
  return result.ok?result.value:result;
}

async function hasQuestCheckpoint() {
  try {
    const directory = await opfsDirectory([".cache"]);
    for (const name of [checkpointName, checkpointWriteJournal]) {
      try {
        await directory.getFileHandle(name);
        return true;
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
    }
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  return false;
}

export async function questBlocksDataSwitch() {
  if (await hasQuestCheckpoint()) return true;
  return offlineTransaction(state => {
    if (state === undefined) return {answer: false};
    const pending = reduce(structuredClone(state), "pendingReward");
    if (!pending.ok) throw new Error(pending.error);
    return {answer: pending.value !== null};
  });
}

export async function acquireQuestLease() {
  if (!navigator.locks)
    return {...fail("このブラウザーではQuestの排他保存を利用できません"), code:"STORAGE_LOCK_UNAVAILABLE"};
  return new Promise(resolve => {
    const request = navigator.locks.request("reorsg-quest-run", {mode: "exclusive", ifAvailable: true},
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
        resolve(ok(new QuestStorage(lease,await generation())));
        await done;
        held = false;
      });
    request.catch(exception => resolve({...fail(exception.message),
      code:"QUEST_LEASE_ACQUIRE_FAILED", exception}));
  });
}

export async function readQuestRecovery() {
  const existing = await boundary(() => offlineTransaction(state => ({answer: state !== undefined})));
  if (!existing.ok) return existing;
  if (!existing.value) {
    const checkpoint = await boundary(hasQuestCheckpoint);
    if (!checkpoint.ok) return checkpoint;
    if (!checkpoint.value) return ok({kind: "home"});
  }
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  try {
    return await acquired.value.recoveryState();
  } finally {
    await acquired.value.release();
  }
}

export async function resumeQuestCheckpoint(expectedDigest, restore, current = () => true) {
  if (typeof expectedDigest !== "string")
    return fail("再開するWaveの保存データを確認してください。");
  if (!current()) return fail("クエストの再開操作が更新されました。");
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(async () => {
    if (!current()) return fail("クエストの再開操作が更新されました。");
    const recovery = await storage.recoveryState();
    if (!recovery.ok) return recovery;
    if (recovery.value.kind !== "resume_confirmation" || recovery.checkpointDigest !== expectedDigest)
      return fail("保存データが更新されました。再試行して確認してください。");
    if (!current()) return fail("クエストの再開操作が更新されました。");
    const restored = await restore(recovery.value.checkpoint);
    return restored.ok ? ok({wave: restored.value, storage}) : restored;
  });
  const resumed = attempt.ok ? attempt.value : attempt;
  if (resumed.ok) return resumed;
  const released = await boundary(() => storage.release());
  return released.ok ? resumed : {...resumed, questCleanupError:released.error};
}

export async function discardUnavailableCheckpoint(expectedDigest, expectedKind) {
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  try {
    return await acquired.value.discardUnavailableCheckpoint(expectedDigest, expectedKind);
  } finally {
    await acquired.value.release();
  }
}

function expiredRewardAction() {
  return {...fail("報酬の確認画面が変更されました。"), code:"QUEST_REWARD_ACTION_EXPIRED"};
}

export async function updateQuestReward(runId, acknowledge, confirmedRecovery = null, current = () => true) {
  if (!current()) return expiredRewardAction();
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  try {
    const recovery = await storage.recoveryState();
    if (!current()) return expiredRewardAction();
    if (!recovery.ok) return recovery;
    if (recovery.value.kind !== "reward" || recovery.value.result.quest_run_id !== runId)
      return await storage.readAppliedReward(runId, acknowledge);
    if (acknowledge) return await storage.acknowledge(runId, current);
    if (recovery.value.result.reward_applied !== true && confirmedRecovery === null) {
      const plan = await storage.rewardRecoveryPlan(runId);
      if (!plan.ok) return plan;
      if (plan.value?.read_only) return {
        ...fail(plan.value.reason), kind:"read_only_recovery",
      };
      if (plan.value !== null) return {
        ...fail("報酬を受け取るための空き容量が不足しています。"),
        kind: "capacity",
        plan: plan.value,
      };
    }
    const received = confirmedRecovery === null || recovery.value.result.reward_applied === true
      ? await storage.receive(runId, current)
      : await storage.receiveRecovered(runId, confirmedRecovery, current);
    if (!received.ok) return received;
    const checked = await storage.recoveryState();
    return ok({...received.value, checkpointCleanupError: checked.ok
      ? checked.value?.result?.checkpointCleanupError
      : checked.error});
  } finally {
    await storage.release();
  }
}

class QuestStorage {
  #lease;
  #busy = false;
  constructor(lease, epoch) { this.#lease = lease; this.#generation = epoch; }
  #generation;
  release() { return this.#lease.release(); }
  async #exclusive(work) {
    if (this.#busy) return fail("Questの保存処理中です");
    this.#busy = true;
    try {
      const result = await boundary(() => this.#lease.perform(()=>guardedWrite(this.#generation,work,["offline-economy-write",...ASSET_STORAGE_WRITE_LOCKS])));
      return result.ok ? result.value : result;
    }
    finally { this.#busy = false; }
  }
  allocateRun(capacity, {current = () => true, verify = () => ok(null)} = {}) {
    return this.#exclusive(async () => {
      const checked = await verify();
      if (!checked.ok) return checked;
      return transaction(state => current() ? reduce(state, "allocateRun", capacity)
        : fail("クエストの開始操作が更新されました。"));
    });
  }
  checkRewardCapacity(capacity) {
    return this.#exclusive(() => transaction(state => reduce(state, "checkRewardCapacity", capacity), "readonly"));
  }
  results() { return this.#exclusive(() => transaction(state => reduce(state, "results"), "readonly")); }
  finalize(runId, questId, rewards, matchesCheckpoint) {
    return this.#exclusive(async () => {
      const existing = await transaction(state => ok(Object.hasOwn(state.results ?? {}, runId)), "readonly");
      if (!existing.ok) return existing;
      if (!existing.value) {
        const directory = await opfsDirectory([".cache"]);
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
        const text = checkpointDecoder.decode(await readCheckpointBytes(directory, checkpointName));
        const verified = await matchesCheckpoint(text);
        if (!verified.ok) return verified;
      }
      return transaction(state => reduce(state, "finalize", runId, questId, rewards.fixed_rewards,
        rewards.drops, rewards.episode_pt_by_character_id, rewards.gold_reward, rewards.gold_breakdown));
    });
  }
  finalizeDefeat(identity, matchesCheckpoint) {
    return this.#exclusive(async () => {
      const directory = await opfsDirectory([".cache"]);
      const restored = await recoverCheckpointWrite(directory);
      if (!restored.ok) return restored;
      const text = checkpointDecoder.decode(await readCheckpointBytes(directory, checkpointName));
      const verified = matchesCheckpoint(text);
      if (!verified.ok) return verified;
      return transaction(state => {
        const matched = reduce(state, "matchesCheckpoint", text, identity.quest_run_id, identity);
        return matched.ok ? reduce(state, "finalizeDefeat", identity) : matched;
      });
    });
  }
  receive(runId, current = () => true) {
    return this.#exclusive(() => transaction(state => current() ? reduce(state, "receive", runId) : expiredRewardAction()));
  }
  readAppliedReward(runId, acknowledge) {
    return this.#exclusive(() => transaction(state => reduce(state, "readAppliedReward", runId, acknowledge), "readonly"));
  }
  rewardRecoveryPlan(runId) {
    return this.#exclusive(() => transaction(state => reduce(state, "rewardRecoveryPlan", runId), "readonly"));
  }
  receiveRecovered(runId, plan, current = () => true) {
    return this.#exclusive(() => transaction(state => {
      if (!current()) return expiredRewardAction();
      const received = reduce(state, "receiveRecovered", runId, plan);
      if (!received.ok) return received;
      if (received.value.read_only) return {...fail(received.value.reason),
        kind:"read_only_recovery", code:"QUEST_REWARD_READ_ONLY_RECOVERY"};
      if (received.value.recovery_plan_changed) return {...fail("確定前に残高が変更されました。"),
        code:"QUEST_REWARD_PLAN_CHANGED"};
      return received;
    }));
  }
  acknowledge(runId, current = () => true) {
    return this.#exclusive(() => transaction(state => current() ? reduce(state, "acknowledge", runId) : expiredRewardAction()));
  }
  readCheckpoint() {
    return this.#exclusive(async () => {
      const result = await boundary(async () => {
        const directory = await opfsDirectory([".cache"]);
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) throw Object.assign(new Error(restored.error), {supportCode:restored.code});
        const handle = await directory.getFileHandle("quest.json");
        return readCheckpointText(await handle.getFile());
      });
      return result;
    });
  }
  recoveryState() {
    return this.#exclusive(async () => {
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const pending = reduce(state.value, "pendingReward");
      if (!pending.ok) return {...pending, kind:"reward_recovery_required", code:"QUEST_REWARD_RECOVERY_REQUIRED"};
      if (pending.value !== null) {
        const result = pending.value.result;
        if (result.reward_applied === true) {
          const cleaned = await boundary(() => this.#clearReceivedCheckpoint(state.value, result));
          if (!cleaned.ok) result.checkpointCleanupError = cleaned.error;
        }
        return pending;
      }
      const opened = await boundary(async () => {
        try {
          const directory = await opfsDirectory([".cache"]);
          const restored = await recoverCheckpointWrite(directory);
          if (!restored.ok) return restored;
          const handle = await directory.getFileHandle(checkpointName);
          return ok({directory, handle});
        } catch (error) {
          if (error.name === "NotFoundError") return ok(null);
          throw error;
        }
      });
      if (!opened.ok) return checkpointRecoveryFailure(opened, "open_checkpoint");
      if (!opened.value.ok) return opened.value;
      if (!opened.value.value) return ok({kind:"home"});
      const {directory, handle} = opened.value.value;
      const read = await boundary(async () => (await handle.getFile()).arrayBuffer());
      if (!read.ok) return checkpointRecoveryFailure(read, "read_checkpoint");
      const bytes = read.value;
      let text;
      try {
        text = checkpointDecoder.decode(bytes);
      } catch {
        return {...fail("再開データの UTF-8 が不正です。保存データを保持しました。"),
          kind:"corrupt", checkpointDigest:await digest(bytes)};
      }
      const recovered = reduce(state.value, "recovery", text);
      if (!recovered.ok || ["resume_confirmation", "defeat_confirmation"].includes(recovered.value.kind)) {
        const checkpointDigest = await digest(bytes);
        return recovered.ok ? {...recovered, checkpointDigest} :
          {...recovered, kind:recovered.kind??"corrupt", checkpointDigest};
      }
      if (recovered.value.kind !== "completed") return recovered;
      const result = recovered.value.result;
      if (result.reward_applied !== true || result.reward_receipt_acknowledged !== true)
        return fail("確定済みのQuest報酬を確認できませんでした。再開データを保持しました。");
      const cleanup = await boundary(() => directory.removeEntry("quest.json"));
      if (!cleanup.ok) return Object.assign(cleanup, {kind:"checkpoint_cleanup_pending",
        code:"QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED", path:"./.cache/" + checkpointName});
      return ok({kind:"home"});
    });
  }
  async #clearReceivedCheckpoint(state, result) {
    let directory, file;
    try {
      directory = await opfsDirectory([".cache"]);
      const restored = await recoverCheckpointWrite(directory);
      if (!restored.ok) throw new Error(restored.error);
      file = await (await directory.getFileHandle("quest.json")).getFile();
    } catch (error) {
      if (error.name === "NotFoundError") return;
      throw error;
    }
    const checked = reduce(state, "recovery", await readCheckpointText(file));
    if (!checked.ok) throw new Error(checked.error);
    if (checked.value.kind !== "completed" ||
        checked.value.result.quest_run_id !== result.quest_run_id)
      throw new Error("受取済みの報酬と再開データが一致しません。");
    await directory.removeEntry("quest.json");
  }
  async savePreparedWave(wave, waveDigest, validate, current) {
    const encoded = await boundary(() => wave.encode_checkpoint(waveDigest));
    if (!encoded.ok) return encoded;
    return this.saveCheckpoint(encoded.value, validate, committed => {
      wave.confirm_checkpoint(waveDigest, committed);
    }, current);
  }
  retryCheckpoint(identity, capacity, validate, current = () => true) {
    const expired = () => fail("クエストの再挑戦操作が更新されました。");
    return this.#exclusive(async () => {
      if (!current()) return expired();
      const directory = await opfsDirectory([".cache"]);
      const restored = await recoverCheckpointWrite(directory);
      if (!restored.ok) return restored;
      const previousBytes = await readCheckpointBytes(directory, "quest.json");
      if (!current()) return expired();
      const previous = checkpointDecoder.decode(previousBytes);
      const verified = await validate(previous);
      if (!verified.ok) return verified;
      const next = await transaction(state => current() ? reduce(state, "retryCheckpoint", previous, identity, capacity)
        : expired());
      if (!next.ok) return next;
      const saved = await this.#writeCheckpoint(directory, next.value, validate, previousBytes, null, current);
      return saved.ok ? ok(next.value) : saved;
    });
  }
  saveCheckpoint(text, validate, confirm = null, current) {
    return this.#exclusive(async () => {
      const validated = await validate(text);
      if (!validated.ok) return validated;
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const result = await boundary(async () => {
        const directory = await opfsDirectory([".cache"], true);
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
        let previousBytes = null;
        try {
          previousBytes = await readCheckpointBytes(directory, "quest.json");
        } catch (error) {
          if (error.name !== "NotFoundError") throw error;
        }
        const previous = previousBytes === null ? null : checkpointDecoder.decode(previousBytes);
        const permitted = reduce(state.value, "canSave", text, previous);
        if (!permitted.ok) return permitted;
        if (text === previous) {
          confirm?.(previous);
          return ok(null);
        }
        return this.#writeCheckpoint(directory, text, validate, previousBytes, confirm, current);
      });
      return result.ok ? result.value : result;
    });
  }
  async #writeCheckpoint(directory, text, validate, previousBytes, confirm, current) {
    if (current && !current()) return fail(expiredCheckpointWrite);
    const expected = new TextEncoder().encode(text);
    await writeFile(directory, "quest.pending.json", text);
    if (!await checkpointBytesMatch(directory, "quest.pending.json", expected))
      return fail("再開データの保存検証に失敗しました");
    const checked = await validate(text);
    if (!checked.ok) return {...fail("再開データの保存検証に失敗しました"), ...checked};
    if (previousBytes !== null) {
      await writeFile(directory, checkpointBackup, previousBytes);
      if (!await checkpointBytesMatch(directory, checkpointBackup, previousBytes))
        return fail("更新前の再開データを退避できませんでした");
    }
    const journal = new TextEncoder().encode(JSON.stringify({
      schema_version:1, previous_sha256:previousBytes === null ? null : await digest(previousBytes),
      next_sha256:await digest(expected),
    }));
    await writeFile(directory, checkpointWriteJournal, journal);
    if (!await checkpointBytesMatch(directory, checkpointWriteJournal, journal))
      return fail("再開データの中断記録を検証できませんでした");
    if (current && !current()) {
      const finished = await boundary(() => finishCheckpointWrite(directory, previousBytes !== null));
      return finished.ok ? fail(expiredCheckpointWrite)
        : checkpointRecoveryFailure(finished, "clean_checkpoint_journal", checkpointWriteJournal);
    }
    // createWritable keeps the prior committed file until close succeeds.
    let cancelled = false;
    const written = await boundary(() => writeFile(directory, checkpointName, text, () => {
      if (current && !current()) {
        cancelled = true;
        throw new Error(expiredCheckpointWrite);
      }
    }));
    if (cancelled) return this.#cancelCheckpointClose(directory, previousBytes);
    if (!written.ok) return checkpointRecoveryFailure(written, "write_checkpoint");
    const readback = await boundary(() => checkpointBytesMatch(directory, "quest.json", expected));
    if (!readback.ok || !readback.value) {
      const rollback = await boundary(async () => {
        if (previousBytes === null) {
          await directory.removeEntry("quest.json");
          return;
        }
        await writeFile(directory, "quest.json", previousBytes);
        if (!await checkpointBytesMatch(directory, "quest.json", previousBytes))
          throw new Error("更新前の再開データの読戻し検証に失敗しました");
      });
      if (!rollback.ok) {
        rollback.error = `更新前の再開データを復元できませんでした: ${rollback.error}`;
        rollback.backupPath = previousBytes === null ? null : `./.cache/${checkpointBackup}`;
        return checkpointRecoveryFailure(rollback, "restore_checkpoint");
      }
      const finished = await boundary(() => finishCheckpointWrite(directory, previousBytes !== null));
      if (!finished.ok) return checkpointRecoveryFailure(finished, "clean_checkpoint_journal", checkpointWriteJournal);
      return fail("再開データの読戻し検証に失敗しました");
    }
    const finished = await boundary(() => finishCheckpointWrite(directory, previousBytes !== null));
    if (!finished.ok) return checkpointRecoveryFailure(finished, "clean_checkpoint_journal", checkpointWriteJournal);
    // Byte equality binds the committed checkpoint to the snapshot validated before replacement.
    confirm?.(text);
    return ok(null);
  }
  async #cancelCheckpointClose(directory, previousBytes) {
    const finished = await boundary(async () => {
      if (previousBytes !== null) {
        if (!await checkpointBytesMatch(directory, checkpointName, previousBytes))
          throw new Error("更新前の再開データを確認できませんでした。");
      } else {
        const placeholder = await optionalCheckpointBytes(directory, checkpointName);
        // Creating the handle can leave an empty file even though close was never called.
        if (placeholder?.length === 0) await directory.removeEntry(checkpointName);
        else if (placeholder) throw new Error("未確定の再開データを確認できませんでした。");
      }
      await finishCheckpointWrite(directory, previousBytes !== null);
    });
    return finished.ok ? fail(expiredCheckpointWrite)
      : checkpointRecoveryFailure(finished, "cancel_checkpoint_write");
  }
  deleteCheckpoint(expectedRunId, explicitlyDeclined = false, wave = null) {
    return this.#exclusive(async () => {
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const permitted = reduce(state.value, "canDelete", expectedRunId, explicitlyDeclined);
      if (!permitted.ok) return permitted;
      const removed = await boundary(async () => {
        const directory = await opfsDirectory([".cache"]);
        const restored = await recoverCheckpointWrite(directory);
        if (!restored.ok) return restored;
        const handle = await directory.getFileHandle("quest.json");
        const matches = reduce(state.value, "matchesCheckpoint",
          await readCheckpointText(await handle.getFile()), expectedRunId, wave);
        if (!matches.ok) return matches;
        await directory.removeEntry("quest.json");
        return ok(null);
      });
      return removed.ok ? removed.value : removed;
    });
  }
  discardUnavailableCheckpoint(expectedDigest, expectedKind) {
    return this.#exclusive(async () => {
      const state = await transaction(value => ok(structuredClone(value)), "readonly");
      if (!state.ok) return state;
      const pending = reduce(state.value, "pendingReward");
      if (!pending.ok) return pending;
      if (pending.value !== null) return fail("受け取り確認待ちの Quest 報酬があります。");
      const directory = await opfsDirectory([".cache"]);
      const handle = await directory.getFileHandle("quest.json");
      const bytes = await (await handle.getFile()).arrayBuffer();
      if (typeof expectedDigest !== "string" || await digest(bytes) !== expectedDigest)
        return fail("保存データが更新されました。再試行して確認してください。");
      if (expectedKind !== undefined) {
        if (!["resume_confirmation", "defeat_confirmation"].includes(expectedKind))
          return fail("この保存状態では再開データを削除できません。");
        const recovery = reduce(state.value, "recovery", checkpointDecoder.decode(bytes));
        if (!recovery.ok || recovery.value.kind !== expectedKind)
          return fail("保存データが更新されました。再試行して確認してください。");
      }
      if (await optionalCheckpointBytes(directory, checkpointWriteJournal))
        await directory.removeEntry(checkpointWriteJournal);
      await directory.removeEntry("quest.json");
      return ok(null);
    });
  }
}
