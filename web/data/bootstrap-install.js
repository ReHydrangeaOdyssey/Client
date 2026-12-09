import init, * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";
import {fail, ok, opfsDirectory, writeFile} from "../shared/io.js";
import {readFixedClientBuild} from "./distribution-metadata.js";
import {stageClientBuild} from "./client-build-candidate.js";
import {checkDictionaryRelease, stageDictionaryRelease} from "./dictionary-release.js";
import {checkedDictionaryReplacement} from "./dictionary-generation.js";
import {ASSET_STORAGE_WRITE_LOCKS, withLocks} from "./offline-store.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {requestBuildWorker} from "./distribution-worker.js";
import {verifyBuildDictionaryCompatibility} from "./build-dictionary-compatibility.js";

export async function installFirstBuild({id, hash, onProgress}) {
  await init();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install"], async () => {
    const state = await reorsgClientBuildState();
    if (state.active || state.pending || state.preparing || state.dictionaryJournal)
      return fail("別の画面で配布データが変更されました。起動用データを再確認してください。");
    const published = await readFixedClientBuild({id, manifestHash:hash});
    if (!published.ok) return published;
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("初回取得の配信範囲を確認できません。");
    const built = await withLocks(ASSET_STORAGE_WRITE_LOCKS, () => stageClientBuild(published.value, scope, onProgress));
    if (!built.ok) return built;
    const release = await checkDictionaryRelease();
    if (!release.ok) return release;
    if (!published.value.generation.supported_dictionary_schema_versions.includes(release.value.manifest.dictionary_schema_version))
      return fail("このClient Buildに対応する素材辞書が公開されていません。");
    const staged = await stageDictionaryRelease(release.value, {onProgress});
    if (!staged.ok) return staged;
    return withLocks(ASSET_STORAGE_WRITE_LOCKS, async () => {
      await requireSettledAssetOperations();
      const dictionary = staged.value;
      const {record} = await checkedDictionaryReplacement(dictionary.generation, {
        commitSha:dictionary.sourceCommit, releaseTag:null, release:dictionary,
      }, null);
      const compatible = await verifyBuildDictionaryCompatibility({
        ...published.value, cacheName:built.value.cacheName,
      }, scope, record);
      if (!compatible.ok) return compatible;
      const request = await requestBuildWorker("client-build-adopt-fixed", {candidate:{
        id, manifestHash:hash, cacheName:built.value.cacheName, dictionary:record,
        gameAssetsHash:built.value.managed.revision, active_revision:1,
      }});
      if (!request?.ok) return {...fail("初回取得した配布データを確定できませんでした。"), diagnostic:request?.reason};
      await writeFile(await opfsDirectory(["assets", "dict"]), "active.json", JSON.stringify(record));
      return ok(null);
    });
  });
}

export async function repairInstalledBuild({id, hash, onProgress}) {
  await init();
  setRustCore(wasm);
  return withLocks(["reorsg-bootstrap-install", "reorsg-client-build-check", ...ASSET_STORAGE_WRITE_LOCKS], async () => {
    const {active, pending, preparing, dictionaryJournal} = await reorsgClientBuildState();
    if (active?.id !== id || active.manifestHash !== hash || pending || preparing || dictionaryJournal)
      return fail("修復対象のBuildが変更されたか、ほかの更新処理が実行中です。");
    await requireSettledAssetOperations();
    const fixed = await readFixedClientBuild({id, manifestHash:hash});
    if (!fixed.ok) return fixed;
    const scope = (await navigator.serviceWorker.getRegistration())?.scope;
    if (!scope) return fail("修復するBuildの配信範囲を確認できません。");
    return stageClientBuild(fixed.value, scope, onProgress, {repairActive:true});
  });
}
