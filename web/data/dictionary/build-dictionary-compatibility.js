import {assetPathKeys, assetPolicy, fail, fetchBytes, ok} from "../../shared/io.js";
import {rustCore} from "../../shared/rust-core.js";
import {SceneAssets} from "../../scene/scene-assets.js";
import {decodeScene} from "../../scene/scene-schema.js";
import {prepareCriticalSceneCheck} from "../../scene/scene-resources.js";
import {staticInventory, verifiedBytes, verifyCachedStaticFile} from "../distribution/distribution-files.js";
import {isOptionalScene} from "../distribution/distribution-plan.js";

const decoder = new TextDecoder("utf-8", {fatal:true});

function incompatible(path, diagnostic) {
  const message = diagnostic === "dictionary_managed_path_conflict"
    ? "素材辞書の参照先がClient Buildの管理ファイルと重複しています。"
    : "素材辞書とClient Buildの素材参照が一致しません。";
  return {...fail(message), kind:"deferred", path, diagnostic,
    logContext:{stage:"verify_build_dictionary_compatibility"}};
}

async function checkScene(bytes, name, candidate, previous) {
  const paths = assetPolicy("sceneRuntimeDictionaryPaths", decoder.decode(bytes), name);
  if (!paths.ok) return incompatible(`assets/scene/${name}.json`, paths.error);
  for (const [path, extension, key] of paths.value) {
    if (!path.startsWith("./assets/") || !await candidate.hasCanonicalAssetKey(key, extension))
      return incompatible(path, "dictionary_scene_path_unavailable");
  }
  if (previous) {
    const scene = decodeScene(rustCore(), bytes, name, {fatal:true});
    if (!scene.ok) return scene;
    if (!scene.value.critical.length) return ok(null);
    const confirm = prepareCriticalSceneCheck(scene.value);
    for (const reference of scene.value.critical) {
      const references = [reference];
      if (!(await confirm(references, previous)).ok) continue;
      const result = await confirm(references, candidate);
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
  previous = null, unavailableScenes, fetchMissingOptionalScenes = false,
} = {}) {
  if (!build.generation?.supported_dictionary_schema_versions.includes(dictionary.dictionary_schema_version))
    return incompatible("asset_dictionary_manifest.json", "dictionary_schema_unsupported");
  const resolver = new SceneAssets();
  const candidate = await resolver.forDictionaryGeneration(dictionary);
  let old;
  try {
    old = previous && await resolver.forDictionaryGeneration(previous);
    const cache = await caches.open(build.cacheName);
    const inventory = await staticInventory(cache, build.manifestHash, scope);
    if (inventory.buildId !== build.id) return incompatible("static_manifest.json", "client_build_id_mismatch");
    const paths = [...inventory.files.keys()].filter(path => path.startsWith("assets/"));
    const managed = new Set(assetPathKeys(paths.map(path => path.slice("assets/".length))));
    managed.delete(null);
    for (const [key, path] of candidate.publishedDictionaryPaths()) {
      if (managed.has(key)) return incompatible(`./assets/${path}`, "dictionary_managed_path_conflict");
    }
    for (const entry of inventory.files.values()) {
      if (entry.kind !== "scene_json" || unavailableScenes?.has(entry.path)) continue;
      const name = entry.path.slice("assets/scene/".length, -".json".length);
      const scene = await readSceneForCompatibility(cache, scope, build, entry, fetchMissingOptionalScenes);
      if (!scene.ok) return scene;
      const checked = await checkScene(scene.value, name, candidate, old);
      if (!checked.ok) return checked;
    }
    return ok(null);
  } finally {
    old?.invalidateDictionaries();
    candidate.invalidateDictionaries();
  }
}
