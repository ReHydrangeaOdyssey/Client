import {assetPolicy, digest, fail, fetchBytes, ok, opfsDirectory, readDirectoryFile, writeFile} from "../shared/io.js";
import {GENERATIONS_PATH, prepareVersionedDictionary} from "./dictionary-generation.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";
import {verifiedBytes} from "./distribution-files.js";

const manifestName = "asset_dictionary_manifest.json";
const extraExtensions = new Set(["css", "html", "js", "json"]);
const decoder = new TextDecoder("utf-8", {fatal:true});

async function fetchFile(path, limit, signal) {
  const request = () => fetchBytes(path, {dictionaryRelease:true, limit, signal});
  const first = await request();
  signal?.throwIfAborted();
  return first.kind === "network" && !first.diagnostic ? request() : first;
}

export async function checkDictionaryRelease(signal) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const latest = await fetchFile(manifestName, limit.value, signal);
  if (!latest.ok) return latest;
  const parsed = assetPolicy("dictionaryManifestV1", decoder.decode(latest.value));
  if (!parsed.ok) return parsed;
  const manifest = parsed.value;
  const prefix = `dictionaries/${manifest.dictionary_version}/`;
  const immutable = await fetchFile(prefix + manifestName, limit.value, signal);
  if (!immutable.ok) return immutable;
  const hash = await digest(latest.value);
  if (hash !== await digest(immutable.value))
    return {...fail("最新辞書目録と固定世代の目録が一致しません。"), diagnostic:"dictionary_manifest_conflict"};
  return ok({manifest, prefix, hash, bytes:immutable.value});
}

async function acquireReleaseFiles(release, signal, progress) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const files = new Map();
  const total = release.manifest.files.length;
  progress("素材辞書を取得・検証中", 0, total);
  for (const entry of release.manifest.files) {
    const result = await fetchFile(release.prefix + entry.path, Math.min(entry.size_bytes, limit.value), signal);
    if (!result.ok) return result;
    const verified = await verifiedBytes(result.value, entry, "dictionary");
    if (!verified.ok) return verified;
    const valid = assetPolicy("dictionaryReleaseText", decoder.decode(verified.value), entry.path.split("/")[0]);
    if (!valid.ok) return {...valid, path:entry.path};
    files.set(entry.path, verified.value);
    progress("素材辞書を取得・検証中", files.size, total);
  }
  return ok(files);
}

export async function stageDictionaryRelease(release, {signal, onProgress = () => {}} = {}) {
  const acquired = await acquireReleaseFiles(release, signal, onProgress);
  if (!acquired.ok) return acquired;
  const files = acquired.value;
  const {manifest} = release;
  const runtimeDigests = manifest.files.filter(({path}) => !extraExtensions.has(path.split("/")[0]))
    .map(({path, sha256}) => ({path, sha256}));
  return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
    const generation = await prepareVersionedDictionary({
      validationLevel:"digest_verified",
      digestListText:JSON.stringify({files:runtimeDigests}),
      signal,
      readSource:path => files.get(path.slice("assets/dict/".length)),
    });
    const parts = [...GENERATIONS_PATH, String(generation.generationId)];
    const root = await opfsDirectory(parts);
    for (const entry of manifest.files) {
      const [extension, name] = entry.path.split("/");
      if (!extraExtensions.has(extension)) continue;
      const directory = await opfsDirectory([...parts, extension], true);
      await writeFile(directory, name, files.get(entry.path));
      const checked = await verifiedBytes(await readDirectoryFile(directory, name), entry, "dictionary");
      if (!checked.ok) return checked;
    }
    await writeFile(root, manifestName, release.bytes);
    if (await digest(await (await readDirectoryFile(root, manifestName)).arrayBuffer()) !== release.hash)
      return fail("保存した辞書目録の読戻しに失敗しました。");
    return ok({generation, version:manifest.dictionary_version,
      schema:manifest.dictionary_schema_version, sourceCommit:manifest.source_commit_sha, hash:release.hash});
  });
}
