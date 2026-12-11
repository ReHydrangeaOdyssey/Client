import {digest, fail, ok} from "../../../shared/io.js";
import {rustCore} from "../../../shared/rust-core.js";
import {GAME_ASSETS_MANIFEST_PATH} from "../../game-assets/asset-source.js";
import {decodeFile, parseGameAssetsManifest} from "../../game-assets/game-assets-files.js";
import {validateCatalog} from "../../game-assets/game-assets-catalog-validation.js";
import {prepareFile} from "./build-file.js";

export async function prepareManagedAssets(cache, candidate, scope, contents, onProgress, sourceOptions, unavailable) {
  const raw = contents.get(GAME_ASSETS_MANIFEST_PATH);
  if (!raw) return fail("GameAssets全量目録がありません。");
  const wasm = rustCore();
  const parsed = parseGameAssetsManifest(wasm, raw);
  if (!parsed.ok) return parsed;
  const staticEntries = new Map(candidate.files.map(entry => [entry.path, entry]));
  const files = Object.create(null);
  const entries = parsed.value.files;
  const totalBytes = entries.reduce((total, entry) =>
    total + (staticEntries.has(entry.path) ? 0 : entry.size_bytes), 0);
  let prepared = 0;
  let received = 0;
  const progress = () => onProgress("ゲームデータを取得・検証中", prepared, entries.length,
    {received, total:Number.isSafeInteger(totalBytes) ? totalBytes : null});
  progress();
  for (const entry of entries) {
    sourceOptions.signal?.throwIfAborted();
    const path = entry.path.slice(2);
    const shared = staticEntries.get(entry.path);
    if (shared && (shared.sha256 !== entry.sha256 || shared.size_bytes !== entry.size_bytes))
      return {...fail("静的配布目録とGameAssets全量目録が一致しません。"), path};
    if (unavailable.has(path)) continue;
    const priorReceived = received;
    const saved = contents.has(path) ? ok(contents.get(path))
      : await prepareFile(cache, candidate, {...entry, path}, scope, "application/octet-stream", {
        ...sourceOptions,
        onBytes(bytes) {
          // The reader reports a cumulative byte count for this response.
          received = priorReceived + bytes;
          progress();
        },
      });
    if (!saved.ok) return saved;
    const decoded = await decodeFile(wasm, entry, saved.value, files, false);
    if (!decoded.ok) return decoded;
    prepared++;
    progress();
  }
  const core = new wasm.GameAssetsCore();
  try {
    sourceOptions.signal?.throwIfAborted();
    const result = validateCatalog(core, parsed.value.text, files);
    const deferredQuest = entries.some(entry => ["quest_json", "quest_metadata_json"].includes(entry.kind)
      && unavailable.has(entry.path.slice(2)));
    const onlyQuestMissing = deferredQuest && result.kind === "missing" &&
      result.blockers?.length === 1 && result.blockers[0] === "missing_quest_json";
    if (!result.ok && !onlyQuestMissing) return result;
    const features = JSON.parse(core.revision_feature_status(deferredQuest));
    if (!features.ok) return features;
    return ok({revision:await digest(raw), entries, manifest:parsed.value.text, files});
  } finally {
    core.free();
  }
}
