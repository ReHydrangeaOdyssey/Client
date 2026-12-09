import {assetPolicy, fail, fetchBytes, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {SceneAssets} from "../scene/scene-assets.js";
import {decodeScene} from "../scene/scene-schema.js";
import {confirmCriticalSceneFiles} from "../scene/scene-resources.js";
import {staticInventory, verifiedBytes, verifyCachedStaticFile} from "./distribution-files.js";
import {isOptionalScene} from "./distribution-scenes.js";

const extensions = ["png", "jpg", "hca", "usm", "plist", "exportjson"];
const decoder = new TextDecoder("utf-8", {fatal:true});

function pathKey(path) {
  const key = assetPolicy("assetPathKey", path);
  if (!key.ok) throw new Error(key.error);
  return key.value;
}

function incompatible(path, diagnostic) {
  return {...fail("素材辞書とClient Buildの素材参照が一致しません。"), kind:"deferred", path, diagnostic};
}

async function checkScene(bytes, name, candidate, previous, preserve, checkCritical) {
  const paths = assetPolicy("sceneDictionaryPaths", decoder.decode(bytes), name);
  if (!paths.ok) return incompatible(`assets/scene/${name}.json`, paths.error);
  for (const path of paths.value) {
    const extension = path.split(".").at(-1).toLowerCase();
    if (!extensions.includes(extension)) continue;
    if (!path.startsWith("./assets/") || !await candidate.canonicalAssetPath(path.slice(9), extension))
      return incompatible(path, "dictionary_scene_path_unavailable");
  }
  if (previous || preserve?.size) {
    const scene = decodeScene(rustCore(), bytes, name, {fatal:true});
    if (!scene.ok) return scene;
    for (const reference of scene.value.critical) {
      const isolated = {...scene.value, critical:[reference]};
      const key = `${name}/${reference}`;
      if (previous) {
        if (!(await confirmCriticalSceneFiles(isolated, previous)).ok) continue;
        preserve?.add(key);
      } else if (!preserve.has(key)) continue;
      if (!checkCritical) continue;
      const result = await confirmCriticalSceneFiles(isolated, candidate);
      if (!result.ok) return incompatible(result.path, "dictionary_critical_asset_lost");
    }
  }
  return ok(null);
}

async function readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes) {
  const cached = await verifyCachedStaticFile(cache, new URL("./" + entry.path, scope), entry, "scene");
  if (cached.kind !== "missing" || !fetchMissingOptionalScenes || !isOptionalScene(entry.path)) return cached;
  const bytes = await fetchBytes(`builds/${build.id}/${entry.path}`, {
    updateRevision:build.manifestHash, limit:entry.size_bytes,
  });
  return bytes.ok ? verifiedBytes(bytes.value, entry, "scene") : bytes;
}

export async function verifyBuildDictionaryCompatibility(build, scope, dictionary, {
  previous = null, preserve, checkCritical = true, unavailableScenes, fetchMissingOptionalScenes = false,
} = {}) {
  if (!build.generation?.supported_dictionary_schema_versions.includes(dictionary.dictionary_schema_version))
    return incompatible("asset_dictionary_manifest.json", "dictionary_schema_unsupported");
  const resolver = new SceneAssets();
  const candidate = await resolver.forDictionaryGeneration(dictionary);
  const old = previous && await resolver.forDictionaryGeneration(previous);
  const cache = await caches.open(build.cacheName);
  const inventory = await staticInventory(cache, build.manifestHash, scope);
  if (inventory.buildId !== build.id) return incompatible("static_manifest.json", "client_build_id_mismatch");
  const managed = new Set();
  for (const path of inventory.files.keys()) {
    if (!path.startsWith("assets/")) continue;
    const key = assetPolicy("assetPathKey", path.slice(7));
    if (key.ok) managed.add(key.value);
  }
  for (const extension of extensions) {
    for (const path of await candidate.paths(extension)) {
      if (managed.has(pathKey(path))) return incompatible(`./assets/${path}`, "dictionary_managed_path_conflict");
    }
  }
  for (const entry of inventory.files.values()) {
    if (entry.kind !== "scene_json" || unavailableScenes?.has(entry.path)) continue;
    const name = entry.path.slice("assets/scene/".length, -".json".length);
    const scene = await readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes);
    if (!scene.ok) return scene;
    const checked = await checkScene(scene.value, name, candidate, old, preserve, checkCritical);
    if (!checked.ok) return checked;
  }
  return ok(null);
}
