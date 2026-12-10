import {assetPolicy, boundary} from "../shared/io.js";

export async function missingInitialScenePaths(readScene, assets, signal) {
  signal.throwIfAborted();
  const bytes = await readScene("scene_downloading");
  signal.throwIfAborted();
  if (!bytes.ok) return new Set();
  const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes.value);
  const paths = assetPolicy("sceneDictionaryPaths", text, "scene_downloading");
  if (!paths.ok) return new Set();
  const missing = new Set();
  for (const path of paths.value) {
    signal.throwIfAborted();
    const source = await boundary(() => assets.file(path));
    signal.throwIfAborted();
    if (source.ok) continue;
    const relative = path.slice("./assets/".length);
    const key = assetPolicy("assetPathKey", relative);
    if (key.ok) missing.add(key.value);
  }
  return missing;
}
