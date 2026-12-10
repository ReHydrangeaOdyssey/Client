import {assetPolicy, boundary, fail, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {activateDictionaryGeneration, prepareDictionaryGeneration, repairActiveDictionaryGeneration} from "./dictionary-staging.js";
import {DECODER} from "./game-assets-files.js";
import {checkDictionaryRelease, repairSavedDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";

export async function prepareStartupDictionaries(options) {
  const attempt = await boundary(() => prepareDictionaries(options));
  const prepared = attempt.ok ? attempt.value : attempt;
  if (prepared.ok) return prepared;
  return {...prepared,
    exception:prepared.exception,
    path:prepared.path ?? prepared.exception?.assetPath,
    startupCode: "ASSET_DICTIONARY_UNAVAILABLE",
    startupMessage: "素材辞書を準備できませんでした。配布データを再ダウンロードしてください。"};
}

export async function requireStartupDictionarySnapshot(sceneAssets) {
  await sceneAssets.prepareDictionaries();
  const empty = [...sceneAssets.dictionaries].find(([, dictionary]) => dictionary.paths.size === 0);
  if (empty || !sceneAssets.dictionaries.size)
    throw Object.assign(new Error("起動に必要な素材辞書が空です。"), {
      supportCode:"ASSET_DICTIONARY_UNAVAILABLE",
      assetPath:empty ? `./assets/dict/${empty[0]}/assets_dict.json` : "./assets/dict/active.json",
    });
}

async function prepareDictionaries({
  sceneAssets, source, metadata, activeBuild, networkOnly, signal,
  onCancelable, onDownload, onProgress,
}) {
  try {
    await requireStartupDictionarySnapshot(sceneAssets);
    return ok(null);
  } catch (error) {
    if (networkOnly) {
      const repaired = await repairSavedDictionaryRelease({signal, onProgress});
      if (repaired && !repaired.ok) return repaired;
      if (repaired?.ok || (!activeBuild && await repairActiveDictionaryGeneration())) {
        await requireStartupDictionarySnapshot(sceneAssets);
        return ok(null);
      }
    }
    // A fixed Build can only use the dictionary generation recorded with its Active reference.
    if (activeBuild) throw error;
    if (error.name !== "NotFoundError") throw error;
  }
  if (!networkOnly) onCancelable();
  signal.throwIfAborted();
  onDownload();
  const release = await checkDictionaryRelease(signal);
  if (release.ok) {
    const verified = await stageDictionaryRelease(release.value, {signal, onProgress});
    if (!verified.ok) return verified;
    return activateInitialDictionary(sceneAssets, verified.value.generation, {
      commitSha:verified.value.sourceCommit, releaseTag:null, release:verified.value,
    });
  }
  if (release.kind !== "missing" || release.path !== "asset_dictionary_manifest.json") return release;
  if (source === null) return {...fail("素材辞書の配信元が設定されていません。"),
    code: "ASSET_DISTRIBUTION_UNCONFIGURED"};
  const verified = verifiedDictionaryOptions(metadata);
  if (!verified.ok) return verified;
  const generation = await prepareDictionaryGeneration({...verified.value, signal, onProgress});
  return activateInitialDictionary(sceneAssets, generation, {
    commitSha: source.commit_sha,
    releaseTag: source.release_tag,
  });
}

async function activateInitialDictionary(sceneAssets, generation, identity) {
  const activated = await activateDictionaryGeneration(generation, {...identity, baseActiveRevision:null});
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("reorsg-dictionary");
    channel.postMessage({generation_id: activated.generation_id});
    channel.close();
  }
  await requireStartupDictionarySnapshot(sceneAssets);
  return ok(null);
}

function verifiedDictionaryOptions(metadata) {
  if (!metadata.dictionaryDigests)
    return {...fail("素材辞書の検証情報が見つかりません。"), code:"ASSET_DICTIONARY_DIGESTS_MISSING"};
  const digestListText = DECODER.decode(metadata.dictionaryDigests);
  const manifest = metadata.manifest && JSON.parse(rustCore().validate_game_assets_manifest(
    DECODER.decode(metadata.manifest)));
  const digests = assetPolicy("dictionaryDigests", digestListText);
  const entries = manifest?.value?.files.filter(entry => entry.kind === "asset_dictionary") ?? [];
  if (!manifest?.ok || !digests.ok || entries.length !== Object.keys(digests.value).length ||
      entries.some(entry => digests.value[entry.path.split("/")[3]] !== entry.sha256))
    return {...fail("素材辞書の検証情報が一致しません。"), code:"ASSET_DICTIONARY_DIGESTS_MISMATCH"};
  return ok({validationLevel: "digest_verified", digestListText});
}
