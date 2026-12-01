import {boundary, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";

const FILE = "quest_party.json";
const SCHEMA = 3;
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
  constructor(validate) { this.#validate = validate; }

  async #locked(work) {
    if (!navigator.locks) return fail("編成の排他保存を利用できません。");
    const result = await boundary(() => navigator.locks.request(LOCK, {mode: "exclusive"}, work));
    return result.ok ? result.value : result;
  }

  read() { return this.#locked(() => this.#read()); }

  async snapshot() {
    const saved = await this.read();
    if (!saved.ok) return saved;
    if (saved.value === null) return fail("Quest編成を選択してください。");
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
    return this.#locked(async () => {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0
          || expectedRevision === Number.MAX_SAFE_INTEGER) return fail("編成Revisionが不正です。");
      const current = await readText();
      if (!current.ok) return current;
      if (current.value !== null) {
        const checked = this.#validate(current.value);
        if (!checked.ok) return checked;
        if (checked.value.revision !== expectedRevision) return fail("別の画面で編成が更新されています。");
      } else if (expectedRevision !== 0) return fail("編成の保存状態が変更されています。");
      // A committed edit increments revision by exactly one; a new party starts at one.
      const candidate = {...edited, schema_version: SCHEMA, revision: expectedRevision + 1};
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
