import {boundary, digest, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {corruptData} from "./data-validation.js";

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
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return corruptData("game_assets", url, "size_mismatch"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return ok(bytes);
}

function sourceUrl(source) {
  if (!source || typeof source.base_url !== "string" || typeof source.ref !== "string"
      || source.ref.length === 0 || Object.keys(source).some(key => !["base_url", "ref"].includes(key)))
    return fail("GameAssetsの配布URLと固定refが未設定です。");
  const url = new URL(source.base_url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
      || !url.pathname.endsWith("/")) return fail("GameAssetsの配布URLが不正です。");
  // Deployment supplies a root pinned to this ref; never resolve a moving GitHub branch here.
  return ok(url);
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
  #candidate = null;
  #partyMasters = null;
  #status = {...fail("ゲームデータが未取得です。"), kind: "missing"};
  constructor(wasm, source) { this.#wasm = wasm; this.#source = source; }
  get status() { return structuredClone(this.#status); }
  get characterIds() { return this.#candidate ? Object.keys(this.#candidate.characters).map(Number).sort((a,b) => a-b) : []; }
  get questIds() { return this.#candidate ? Object.keys(this.#candidate.quest_paths).map(Number).sort((a,b) => a-b) : []; }
  validateQuestParty(text) {
    if (!this.#partyMasters) return fail("編成を検証するMasterが未取得です。");
    const {character_csv, ability_csv, formation_csv} = this.#partyMasters;
    return JSON.parse(this.#wasm.validate_quest_party(text, character_csv, ability_csv, formation_csv));
  }
  questReady(id) {
    if (!Number.isInteger(id) || !this.questIds.includes(id)) return fail("指定されたQuestデータがありません。");
    return this.status;
  }
  async prepare({redownload = false} = {}) {
    if (!navigator.locks) return fail("ゲームデータの排他保存を利用できません。");
    const result = await boundary(() => navigator.locks.request("reorsg-game-assets", {mode: "exclusive"},
      () => this.#prepare(redownload)));
    this.#status = result.ok ? result.value : result;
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
    if (!/^[a-f0-9]{64}$/.test(marker?.revision)) return corruptData("game_assets", MANIFEST, "invalid_revision");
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
  #validate(manifest, files) {
    const parsed = JSON.parse(this.#wasm.validate_game_assets_sources(manifest, JSON.stringify(files)));
    if (!parsed.ok) return corruptData("game_assets", MANIFEST, parsed.error);
    this.#candidate = parsed.value;
    const entries = JSON.parse(manifest).files;
    const kinds = ["character_csv", "ability_csv", "formation_csv"];
    this.#partyMasters = kinds.every(kind => entries.some(entry => entry.kind === kind))
      ? Object.fromEntries(kinds.map(kind => [kind, files[entries.find(entry => entry.kind === kind).path]])) : null;
    return {...fail("このゲームデータはまだ実行できません。対応するデータ形式と戦闘処理の準備が必要です。"), kind: "unsupported",
      blockers: parsed.value.blockers};
  }
}
