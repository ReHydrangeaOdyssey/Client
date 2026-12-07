import {assetPolicy, digest, opfsDirectory} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

async function read(directory, name) {
  const file = await (await directory.getFileHandle(name)).getFile();
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("GameAssets metadata exceeds the JSON size limit");
  return file.arrayBuffer();
}

function pathKey(path) {
  const result = assetPolicy("assetPathKey", path.slice("./assets/".length));
  return result.ok ? result.value : null;
}

// Call while holding the asset writer locks so the active reference cannot change.
export async function managedAssetPathKeys() {
  let bytes;
  try {
    const control = await opfsDirectory(["cache", "game_assets"]);
    bytes = await read(control, "candidate.json");
  } catch (error) {
    if (error.name === "NotFoundError") return new Set();
    throw error;
  }
  try {
    const decoder = new TextDecoder("utf-8", {fatal: true});
    const marker = JSON.parse(decoder.decode(bytes));
    if (!assetPolicy("source", marker.source).ok || !assetPolicy("revision", marker.revision).ok)
      throw new Error("Invalid active GameAssets reference");
    const directory = await opfsDirectory(["cache", "game_assets", marker.source.commit_sha, marker.revision]);
    const manifest = await read(directory, "game_assets_manifest.json");
    if (await digest(manifest) !== marker.revision) throw new Error("GameAssets manifest hash mismatch");
    const parsed = JSON.parse(rustCore().validate_game_assets_manifest(decoder.decode(manifest)));
    if (!parsed.ok) throw new Error(parsed.error);
    return new Set(parsed.value.files.map(entry => pathKey(entry.path)).filter(key => key !== null));
  } catch (error) {
    throw Object.assign(new Error("配布データの保護範囲を確認できませんでした。", {cause:error}),
      {supportCode:"MANAGED_ASSET_INDEX_UNAVAILABLE"});
  }
}

export function isManagedAssetPath(keys, path) {
  return keys.has(pathKey(path));
}
