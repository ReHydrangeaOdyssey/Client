import {boundary, digest, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";

import {rustCore} from "../shared/rust-core.js";

import {ASSET_STORAGE_WRITE_LOCKS, generation,guardedWrite} from "../data/offline-store.js";

const FILE = "quest_party.json";

const LOCK = "reorsg-quest-party";

async function readFile() {
  try {
    const directory = await opfsDirectory(["settings"]);
    return ok(await (await directory.getFileHandle(FILE)).getFile());
  } catch (error) {
    if (error.name === "NotFoundError") return ok(null);
    return fail(error.message);
  }
}

async function readText() {
  const file = await readFile();
  return file.ok && file.value !== null ? ok(await file.value.text()) : file;
}

// Validators use the currently verified GameAssets; missing masters are never empty equipment.
export class QuestPartyStorage {
  #validate;
  #edit = null;
  #replacement = null;
  constructor(validate) { this.#validate = validate; }

  async #locked(work, epoch) {
    return guardedWrite(epoch,work,["offline-economy-write",LOCK,...ASSET_STORAGE_WRITE_LOCKS]);
  }

  async read() {
    const result=await boundary(async()=>this.#locked(()=>this.#read(), await generation()));
    return result.ok?result.value:result;
  }

  async beginEdit() {
    const token = Symbol();
    this.#edit = {token};
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await this.#read();
        if (!saved.ok) return saved;
        if (this.#edit?.token !== token) return fail("編成の編集が更新されました。");
        this.#edit = {token, epoch, revision:saved.value?.revision ?? 0};
        return ok({token, party:saved.value});
      }, epoch);
    });
    return result.ok ? result.value : result;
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

  async beginUnsupportedPartyEdit() {
    const token = Symbol();
    this.#replacement = {token};
    const result = await boundary(async () => {
      const epoch = await generation();
      return this.#locked(async () => {
        const saved = await readFile();
        if (!saved.ok) return saved;
        if (!saved.value || this.#validate(await saved.value.text()).code !== "QUEST_PARTY_SCHEMA_UNSUPPORTED")
          return fail("再編集の対象となる非対応の編成がありません。");
        const hash = await digest(await saved.value.arrayBuffer());
        if (this.#replacement?.token !== token) return fail("編成の再編集が更新されました。");
        this.#replacement = {token, epoch, hash};
        return ok(token);
      }, epoch);
    });
    return result.ok ? result.value : result;
  }

  saveUnsupportedPartyEdit(edited, token) {
    const replacement = this.#replacement;
    if (!replacement || token !== replacement.token)
      return Promise.resolve(fail("編成を再編集するには確認し直してください。"));
    return this.#locked(async () => {
      if (this.#replacement !== replacement) return fail("編成の再編集が更新されました。");
      const current = await readFile();
      if (!current.ok) return current;
      if (!current.value || await digest(await current.value.arrayBuffer()) !== replacement.hash)
        return fail("編成ファイルが変更されました。再編集するには確認し直してください。");
      const saved = await this.#validateAndCommit(null, edited, 0, current.value);
      if (saved.ok && this.#replacement === replacement) this.#replacement = null;
      return saved;
    }, replacement.epoch);
  }

  save(edited, token) {
    const edit = this.#edit;
    if (!edit || token !== edit.token)
      return Promise.resolve(fail("編成を読み直してから保存してください。"));
    return this.#locked(async () => {
      if (this.#edit !== edit) return fail("編成の編集が更新されました。");
      const revision = JSON.parse(rustCore().quest_party_edit(JSON.stringify([null,null,edit.revision]), true));
      if (!revision.ok) return revision;
      const current = await readText();
      if (!current.ok) return current;
      let previous = null;
      if (current.value !== null) {
        const checked = this.#validate(current.value);
        if (!checked.ok) return checked;
        previous = checked.value;
      }
      const saved = await this.#validateAndCommit(previous, edited, edit.revision, current.value);
      if (saved.ok && this.#edit === edit) this.#edit = null;
      return saved;
    }, edit.epoch);
  }

  #validateAndCommit(previous, edited, expectedRevision, backup) {
    const proposed = JSON.parse(rustCore().quest_party_edit(JSON.stringify([previous,edited,expectedRevision]), false));
    if (!proposed.ok) return proposed;
    const checked = this.#validate(JSON.stringify(proposed.value));
    return checked.ok ? this.#commit(checked.value, backup) : checked;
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
