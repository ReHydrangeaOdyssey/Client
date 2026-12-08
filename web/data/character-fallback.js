import {boundary, digest, fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {corruptData} from "./data-validation.js";
import {guardedWrite, generation} from "./offline-store.js";
import {DECODER, checkedBytes, decodeFile, decodeImageBitmap, readFile} from "./game-assets-files.js";
import {CHARACTER_FALLBACK, clientDataUrl, download} from "./asset-source.js";

const imageName = "character.png";
const recordName = "character-fallback.json";

async function readSavedBytes(directory, name, redownload) {
  if (redownload) return null;
  try {
    return await readFile(directory, name);
  } catch (error) {
    if (error?.name === "NotFoundError") return null;
    throw error;
  }
}

export class CharacterFallback {
  #wasm;
  #source;
  #distributionManifest;
  #entry = null;

  constructor(wasm, source, distributionManifest) {
    this.#wasm = wasm;
    this.#source = source;
    this.#distributionManifest = distributionManifest;
  }

  async prepare(staticEntry, {redownload = false, signal, onInitial = () => {}} = {}) {
    if (!this.#source) return {...fail("The fallback image release source is not configured"),
      code: "ASSET_DISTRIBUTION_UNCONFIGURED", path: CHARACTER_FALLBACK};
    const result = await boundary(async () => guardedWrite(await generation(), async () => {
      const directory = await opfsDirectory(["assets", "fallback_assets"], true);
      const control = await opfsDirectory(["cache", "game_assets", String(this.#source.commit_sha)], true);
      const storedRecord = await readSavedBytes(control, recordName, redownload);
      let record = storedRecord === null ? null : JSON.parse(DECODER.decode(storedRecord));
      const acquiredManifest = !record;
      if (acquiredManifest) {
        if (!redownload) onInitial();
        const manifest = await this.#distributionManifest(signal);
        if (!manifest.ok) return {...manifest, path: CHARACTER_FALLBACK};
        record = {source: this.#source, manifest: new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(manifest.value), sha256: await digest(manifest.value)};
      }
      if (typeof record.manifest !== "string")
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const bytes = new TextEncoder().encode(record.manifest);
      if (record.source?.commit_sha !== this.#source.commit_sha ||
          record.source?.release_tag !== this.#source.release_tag || await digest(bytes) !== record.sha256)
        return corruptData("game_assets", CHARACTER_FALLBACK, "invalid_saved_manifest");
      const parsed = JSON.parse(this.#wasm.validate_game_assets_manifest(DECODER.decode(bytes)));
      if (!parsed.ok) return corruptData("game_assets", CHARACTER_FALLBACK, parsed.error);
      const entry = parsed.value.files.find(file => file.kind === "fallback_asset" && file.path === CHARACTER_FALLBACK);
      if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "missing_manifest_entry");
      if (staticEntry && (staticEntry.size_bytes !== entry.size_bytes || staticEntry.sha256 !== entry.sha256))
        return corruptData("game_assets", CHARACTER_FALLBACK, "static_manifest_mismatch");
      const image = await readSavedBytes(directory, imageName, redownload);
      const received = image ? ok(image) : await download(clientDataUrl(CHARACTER_FALLBACK), entry.size_bytes, {signal});
      if (!received.ok) return {...received, path: CHARACTER_FALLBACK};
      const checked = await checkedBytes(entry, received.value);
      if (!checked.ok) return checked;
      const decoded = await boundary(() => decodeFile(this.#wasm, entry, checked.value, {}));
      if (!decoded.ok) return corruptData("game_assets", CHARACTER_FALLBACK, decoded.error);
      if (!decoded.value.ok) return decoded.value;
      signal?.throwIfAborted();
      if (!image) {
        await writeFile(directory, imageName, checked.value);
        const saved = await checkedBytes(entry, await readFile(directory, imageName));
        if (!saved.ok) return saved;
      }
      if (acquiredManifest) await writeFile(control, recordName, JSON.stringify(record));
      this.#entry = entry;
      return ok(null);
    }));
    return result.ok ? result.value : {...result, path: CHARACTER_FALLBACK};
  }

  async readImage() {
    const entry = this.#entry;
    if (!entry) return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_not_ready");
    const result = await boundary(async () => {
      const directory = await opfsDirectory(["assets", "fallback_assets"]);
      const checked = await checkedBytes(entry, await readFile(directory, imageName));
      if (!checked.ok) return checked;
      const bitmap = await decodeImageBitmap(this.#wasm, "png", checked.value);
      if (this.#entry === entry) return ok(bitmap);
      bitmap.close();
      return corruptData("game_assets", CHARACTER_FALLBACK, "fallback_changed");
    });
    return result.ok ? result.value : corruptData("game_assets", CHARACTER_FALLBACK, result.error);
  }
}
