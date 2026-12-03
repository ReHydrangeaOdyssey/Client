import {boundary, digest, fail, ok, assetPolicy, opfsDirectory, writeFile} from "../shared/io.js";
import {corruptData} from "./data-validation.js";
import {guardedWrite,generation} from "./offline-store.js";

import {rustCore} from "../shared/rust-core.js";

const MANIFEST = "game_assets_manifest.json";
const MANIFEST_LIMIT = 8_000_000;
const DECODER = new TextDecoder("utf-8", {fatal: true});
// Preserve BOM bytes so each CSV parser decides its own header contract.
const CSV_DECODER = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

async function download(url, limit) {
  const response = await fetch(url, {credentials: "omit", redirect: "error", cache: "no-store"});
  if (!response.ok || !response.body) return {...fail("ゲームデータを取得できません。再ダウンロードしてください。"),
    kind: response.status === 404 ? "missing" : "network"};
  const reader = response.body.getReader();
  const buffer = new (rustCore().ApiResponseBody)(limit);
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (!buffer.append(value)) { await reader.cancel(); return corruptData("game_assets", url, "size_mismatch"); }
    }
    return ok(buffer.take());
  } finally { reader.releaseLock(); buffer.free(); }
}

function sourceUrl(source) {
  const checked = assetPolicy("source", source);
  if (!checked.ok) return checked;
  const url = new URL(source.base_url);
  const validated = assetPolicy("sourceUrl", Object.fromEntries(["protocol","username","password","search","hash","pathname"].map(key => [key,url[key]])));
  return validated.ok ? ok(url) : validated;
}

async function readFile(directory, name) {
  return new Uint8Array(await (await (await directory.getFileHandle(name)).getFile()).arrayBuffer());
}

async function checkedBytes(entry, bytes) {
  if (bytes.byteLength !== entry.size_bytes) return corruptData("game_assets", entry.path, "size_mismatch");
  if (await digest(bytes) !== entry.sha256) return corruptData("game_assets", entry.path, "hash_mismatch");
  return ok(bytes);
}

export class GameAssets {
  #wasm;
  #source;
  #core;
  constructor(wasm, source) { this.#wasm = wasm; this.#source = source; this.#core = new wasm.GameAssetsCore(); }
  get status() { return JSON.parse(this.#core.status()); }
  get characterIds() { return JSON.parse(this.#core.ids(false)); }
  get questIds() { return JSON.parse(this.#core.ids(true)); }
  validateQuestParty(text) { return JSON.parse(this.#core.party(text)); }
  questReady(id) { return JSON.parse(this.#core.quest_ready(JSON.stringify(id) ?? "null")); }
  gachaReady(kind, id) { return JSON.parse(this.#core.gacha_ready(kind, id)); }
  initialEconomyState() { return JSON.parse(this.#core.initial_economy_state()); }
  async prepare({redownload = false} = {}) {
    if (!navigator.locks) return fail("ゲームデータの排他保存を利用できません。");
    const result = await boundary(async () => guardedWrite(await generation(),
      () => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"},
        () => this.#prepare(redownload))));
    this.#core.set_status(JSON.stringify(result.ok ? result.value : result));
    return this.status;
  }
  async #prepare(redownload) {
    if (!redownload) {
      const saved = await this.#local();
      // Only an absent local collection triggers initial acquisition. Corruption is explicit retry.
      if (saved.kind !== "missing") return saved;
    }
    const source = sourceUrl(this.#source);
    if (!source.ok) return source;
    const received = await download(new URL(MANIFEST, source.value), MANIFEST_LIMIT);
    if (!received.ok) return received;
    const text = DECODER.decode(received.value);
    const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(text));
    if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
    const revision = await digest(received.value);
    const stage = await opfsDirectory(["cache", "game_assets", revision], true);
    const files = {};
    for (const entry of parsed.value.files) {
      const receivedFile = await download(new URL(entry.path.slice(2), source.value), entry.size_bytes);
      if (!receivedFile.ok) return receivedFile;
      const checked = await checkedBytes(entry, receivedFile.value);
      if (!checked.ok) return checked;
      await writeFile(stage, entry.sha256, checked.value);
      const saved = await checkedBytes(entry, await readFile(stage, entry.sha256));
      if (!saved.ok) return saved;
      files[entry.path] = (["formation_csv", "offline_item_csv"].includes(entry.kind) ? CSV_DECODER : DECODER).decode(saved.value);
    }
    const result = this.#validate(text, files);
    if (result.kind === "corrupt") return result;
    await writeFile(stage, MANIFEST, received.value);
    const control = await opfsDirectory(["cache", "game_assets"], true);
    await writeFile(control, "candidate.json", JSON.stringify({revision, source: this.#source}));
    // Unconfirmed schemas stay in staging: do not replace root assets or an existing Active set.
    return result;
  }
  async #local() {
    let marker;
    try {
      const control = await opfsDirectory(["cache", "game_assets"]);
      marker = JSON.parse(DECODER.decode(await readFile(control, "candidate.json")));
    } catch (error) {
      if (error.name === "NotFoundError") return {...fail("ゲームデータが未取得です。"), kind: "missing"};
      return corruptData("game_assets", MANIFEST, "invalid_local_marker");
    }
    if (!assetPolicy("revision", marker?.revision).ok) return corruptData("game_assets", MANIFEST, "invalid_revision");
    const saved = await boundary(() => this.#readStage(marker.revision));
    return saved.ok ? saved.value : corruptData("game_assets", MANIFEST, "missing_file_or_invalid_encoding");
  }
  async #readStage(revision) {
    const stage = await opfsDirectory(["cache", "game_assets", revision]);
    const raw = await readFile(stage, MANIFEST);
    if (await digest(raw) !== revision) return corruptData("game_assets", MANIFEST, "hash_mismatch");
    const text = DECODER.decode(raw);
    const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(text));
    if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
    const files = {};
    for (const entry of parsed.value.files) {
      const checked = await checkedBytes(entry, await readFile(stage, entry.sha256));
      if (!checked.ok) return checked;
      files[entry.path] = (["formation_csv", "offline_item_csv"].includes(entry.kind) ? CSV_DECODER : DECODER).decode(checked.value);
    }
    return this.#validate(text, files);
  }
  #validate(manifest, files) { return JSON.parse(this.#core.validate(manifest, JSON.stringify(files))); }
}
