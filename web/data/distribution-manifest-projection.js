import {assetPolicy, digest} from "../shared/io.js";
import {GAME_ASSETS_MANIFEST_PATH, GAME_ASSETS_SOURCE_PATH} from "./asset-source.js";
import {openBuildFile} from "./client-build-storage.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", {fatal:true});

export function projectBuildMetadata(manifest, files) {
  files.set(GAME_ASSETS_SOURCE_PATH, encoder.encode(JSON.stringify({
    schema_version:2, commit_sha:manifest.game_assets_commit_sha, release_tag:null,
  })));
  files.set(GAME_ASSETS_MANIFEST_PATH, projectGameAssetsManifest(manifest));
}

function projectGameAssetsManifest(manifest) {
  return encoder.encode(JSON.stringify({
    schema_version:1, files:manifest.files.filter(entry =>
      entry.path.startsWith("./assets/") && entry.kind !== "scene_index"),
  }));
}

export async function readBuildGameAssetsManifest(id, manifestHash) {
  try {
    return new Uint8Array(await (await openBuildFile(id, GAME_ASSETS_MANIFEST_PATH)).arrayBuffer());
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  const file = await openBuildFile(id, "static_manifest.json");
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("Client manifest exceeds the JSON size limit");
  const raw = await file.arrayBuffer();
  if (await digest(raw) !== manifestHash) throw new Error("Client manifest hash mismatch");
  const parsed = assetPolicy("staticManifestV3", decoder.decode(raw));
  if (!parsed.ok || parsed.value.client_build_id !== id) throw new Error("Invalid Client manifest identity");
  return projectGameAssetsManifest(parsed.value);
}
