import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";

import {rustCore} from "../shared/rust-core.js";

import {ASSET_STORAGE_WRITE_LOCKS, generation,guardedWrite} from "../data/offline-store.js";

const FILE = "quest_party.json";

const LOCK = "reorsg-quest-party";

async function readText() {
  try {
    const directory = await opfsDirectory(["settings"]);
    return ok(await (await (await directory.getFileHandle(FILE)).getFile()).text());
  } catch (error) {
    if (error.name === "NotFoundError") return ok(null);
    return fail(error.message);
  }
}

// Validators use the currently verified GameAssets; missing masters are never empty equipment.
export class QuestPartyStorage {
  #validate;
  #generation = null;
  constructor(validate) { this.#validate = validate; }

  async #locked(work) {
    return guardedWrite(this.#generation,work,["offline-economy-write",LOCK,...ASSET_STORAGE_WRITE_LOCKS]);
  }

  async read() {
    const result=await boundary(async()=>{this.#generation=await generation();return this.#locked(()=>this.#read());});
    return result.ok?result.value:result;
  }

  async snapshot() {
    const saved = await this.read();
    if (!saved.ok) return saved;
    if (saved.value === null)
      return {...fail("クエストの編成を保存してから開始してください。"), code:"QUEST_PARTY_NOT_CONFIGURED"};
    const {formation_id, members, revision} = saved.value;
    return ok({party_snapshot: structuredClone({formation_id, members}), party_revision: revision});
  }

  async #read() {
    const saved = await readText();
    if (!saved.ok) return saved;
    if (saved.value === null) return ok(null);
    return this.#validate(saved.value);
  }

  save(edited, expectedRevision) {
    if(this.#generation===null)return Promise.resolve(fail("編成を読み直してから保存してください。"));
    return this.#locked(async () => {
      const revision = JSON.parse(rustCore().quest_party_edit(JSON.stringify([null,null,expectedRevision]), true));
      if (!revision.ok) return revision;
      const current = await readText();
      if (!current.ok) return current;
      let previous = null;
      if (current.value !== null) {
        const checked = this.#validate(current.value);
        if (!checked.ok) return checked;
        previous = checked.value;
      }
      const proposed = JSON.parse(rustCore().quest_party_edit(JSON.stringify([previous,edited,expectedRevision]), false));
      if (!proposed.ok) return proposed;
      const candidate = proposed.value;
      const checked = this.#validate(JSON.stringify(candidate));
      if (!checked.ok) return checked;
      return this.#commit(checked.value, current.value);
    });
  }

  async #commit(candidate, previous) {
    const text = JSON.stringify(candidate);
    const temp = await opfsDirectory(["cache", "temp", "quest_party"], true);
    if (previous !== null) await writeFile(temp, "previous.json", previous);
    await writeFile(temp, "pending.json", text);
    const staged = await (await (await temp.getFileHandle("pending.json")).getFile()).text();
    const checked = this.#validate(staged);
    if (!checked.ok || staged !== text) return fail("編成の保存検証に失敗しました。");
    const settings = await opfsDirectory(["settings"], true);
    // createWritable publishes on successful close; the previous committed file survives an aborted write.
    await writeFile(settings, FILE, staged);
    const saved = await readText();
    if (!saved.ok || saved.value !== staged) return {...fail("編成の読戻し確認が必要です。"), kind: "recovery_required"};
    const verified = this.#validate(saved.value);
    return verified.ok ? ok(structuredClone(verified.value)) : verified;
  }
}
