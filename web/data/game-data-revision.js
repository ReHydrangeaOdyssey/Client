import {boundary, fail, ok} from "../shared/io.js";
import {confirmCriticalSceneFiles} from "../scene/scene-resources.js";
import {decodeScene} from "../scene/scene-schema.js";
import {activateStagedDistribution, checkDistributionRevision, prepareDistribution} from "./distribution.js";
import {prepareDictionaryFromRevision} from "./dictionary-staging.js";
import {gameDataError} from "./game-data-diagnostics.js";

export async function checkAndActivateGameDataRevision({
  gameDataIdentity, activeBuild, gameAssets, current, chooseImportGroup, validateDistributionSources, wasm, sceneAssets,
}) {
  const attempt = await boundary(() => checkDistributionRevision(gameDataIdentity, activeBuild));
  const revision = attempt.ok ? attempt.value : attempt;
  if (!revision.ok) return {...revision, userMessage:gameDataError(revision, "GAME_DATA_REVISION_CHECK_FAILED",
    "修正版を確認できませんでした。")};
  if (!revision.value.changed) return ok(null);
  const startup = await prepareDistribution({networkOnly:true, expectedRevision:revision.value.staticRevision,
    validateCandidate:validateDistributionSources});
  if (!startup.ok) return {...startup, userMessage:gameDataError(startup, "STATIC_REVISION_STAGE_FAILED",
    "修正版の起動データを準備できませんでした。")};
  const staged = await gameAssets.stageRevision({...revision.value, sharedAssets:startup.value.sharedAssets});
  if (!staged.ok) return {...staged, userMessage:gameDataError(staged, "GAME_DATA_REVISION_STAGE_FAILED",
    "修正版の配布データを準備できませんでした。")};
  const dictionaries = await boundary(() => prepareDictionaryFromRevision(staged.stagedRevision));
  if (!dictionaries.ok) return {...dictionaries, userMessage:gameDataError(dictionaries, "DICTIONARY_REVISION_STAGE_FAILED",
    "修正版の素材辞書を準備できませんでした。")};
  if (!current()) return fail("配布データの確認画面が更新されました。");
  const dictionaryCandidate = dictionaries.value && {
    generation:dictionaries.value,
    chooseRelocationGroup: (name, groups) => current() ? chooseImportGroup(name, groups) : null,
    confirmRelocation: ({sources, targets, overwrites, existing, evidence}) => {
      if (!current()) return false;
      const paths = targets.map(path => overwrites.includes(path)
        ? `${path}（上書き、現在の SHA-256 ${existing[path].sha256}）` : path);
      return window.confirm([`「${evidence.original_filename}」の保存先を変更して、修正版を適用しますか？`,
        `配置する素材の SHA-256 ${evidence.sha256}`, "現在の保存先", ...sources, "変更後の保存先", ...paths].join("\n"));
    },
    async validateTitle(bytes, record) {
      const schema = decodeScene(wasm, bytes, "title", {fatal: true});
      if (!schema.ok) return schema;
      const assets = await sceneAssets.forDictionaryGeneration(record);
      return confirmCriticalSceneFiles(schema.value, assets);
    },
  };
  const activated = await activateStagedDistribution(startup.value.version, startup.value.clientBuildId, dictionaryCandidate);
  if (!activated.ok) return {...activated, userMessage:gameDataError(activated, "STATIC_REVISION_ACTIVATION_FAILED",
    "修正版を適用できませんでした。別のタブで Client を開いている場合は閉じてから再試行してください。")};
  location.reload();
  return ok(null);
}
