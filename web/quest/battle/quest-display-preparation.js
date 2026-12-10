import {prepareDisplayModel} from "../../graphics/animation-assets.js";
import {reportError} from "../../shared/error-log.js";
import {boundary, fail, ok} from "../../shared/io.js";
import {readCharacterDisplaySettings} from "../display-settings/character-display-settings.js";
import {readEnemyDisplaySettings} from "../display-settings/enemy-display-settings.js";

function settingsText(result) {
  return result.ok ? JSON.stringify(result.value) : null;
}

export async function prepareQuestDisplayModels(wave, {assets, gameAssets, allyOrientation, current, signal, plan, registerAssetCheck,
  describe = prepareDisplayModel, readCharacters = readCharacterDisplaySettings,
  readEnemies = readEnemyDisplaySettings}) {
  const obsolete = () => fail("クエストの表示素材準備が失効しました。");
  if (!current()) return obsolete();
  const {characters, enemies} = plan ?? JSON.parse(wave.display_resource_ids());
  const questId = plan?.questId ?? wave.quest_id();
  const [characterSettings, enemySettings] = await Promise.all([
    boundary(readCharacters), boundary(readEnemies),
  ]);
  if (!current()) return obsolete();
  const savedCharacters = settingsText(characterSettings);
  const savedEnemies = settingsText(enemySettings);
  if (registerAssetCheck) {
    const selections = [savedCharacters, savedEnemies];
    registerAssetCheck(async () => {
      const latest = await Promise.all([boundary(readCharacters), boundary(readEnemies)]);
      const unchanged = latest.every((result, index) => settingsText(result) === selections[index]);
      return unchanged ? ok(null) : {...fail("クエストの表示モデル設定が変更されました。"),
        code:"QUEST_ADMISSION_ASSETS_CHANGED"};
    });
  }
  const selectors = [
    [characters, "character", characterSettings,
      id => gameAssets.characterMovementModel(savedCharacters, id, allyOrientation)],
    [enemies, "enemy", enemySettings,
      id => gameAssets.enemyMovementModel(savedEnemies, questId, id, "left")],
  ];
  const inspected = new Map();
  const models = new Map();
  const references = new Map();
  let fallback;
  const dispose = (release = () => {}) => {
    for (const entry of inspected.values()) {
      if (!entry.ok) continue;
      for (const image of entry.value.images) release(image);
      entry.value.dispose();
    }
    inspected.clear();
    references.clear();
    models.clear();
    if (fallback) {
      release(fallback);
      fallback.close();
      fallback = null;
    }
  };
  let complete = false;
  try {
    for (const [ids, masterKind, settings, select] of selectors) {
      for (const id of ids) {
        if (!current()) return obsolete();
        const selection = settings.ok ? select(id) : settings;
        if (selection.ok && !selection.value) continue;
        const model = selection.ok ? selection.value : null;
        let checked = selection;
        let diagnostic = "display_model_selection_unreadable";
        if (model) {
          if (!inspected.has(model.file)) {
            const reads = assets.trackAssetReads?.(signal);
            try {
              inspected.set(model.file, await boundary(() => describe(model.file, assets, {signal:reads?.signal ?? signal})));
              if (reads) references.set(model.file, {paths:reads.paths, current:true});
            } finally { reads?.finish(); }
          }
          if (!current()) return obsolete();
          checked = inspected.get(model.file);
          diagnostic = "display_model_animation_unavailable";
          if (checked.ok && (checked.value.fingerprint !== model.fingerprint ||
              checked.value.structureSha256 !== model.structureSha256)) {
            diagnostic = "display_model_fingerprint_changed";
            checked = fail("登録時から表示モデルの構成が変わりました。");
          } else if (checked.ok && !checked.value.armatures.includes(model.armatureName)) {
            diagnostic = "display_model_armature_missing";
            checked = fail("選択されたArmatureが表示モデルにありません。");
          }
        }
        if (!checked.ok) {
          reportError("QUEST_DISPLAY_MODEL_FAILED", {
            component:"quest", operation:"prepare_all_wave_display_models", exception:checked.exception,
            occurrence:checked.exception ?? checked,
            detail:{quest_id:questId, master_kind:masterKind, id, path:model?.file, diagnostic},
          });
          if (model && diagnostic !== "display_model_armature_missing")
            gameAssets.invalidateDisplayModel(model.structureRef, model);
        } else if (model) {
          models.set(`${masterKind}/${id}`, model);
        }
      }
    }
    const selectedFiles = new Set([...models.values()].map(model => model.file));
    for (const [file, entry] of inspected) {
      if (selectedFiles.has(file)) continue;
      if (entry.ok) entry.value.dispose();
      inspected.delete(file);
      references.delete(file);
    }
    // Even a verified model may lack an individual movement and use the fallback.
    if (!current()) return obsolete();
    const image = await gameAssets.readCharacterFallbackImage({signal, registerAssetCheck});
    if (!image.ok) return image;
    fallback = image.value;
    if (!current()) return obsolete();
    complete = true;
    return ok({
      fallback,
      modelFor:actor => models.get(`${actor.ally ? "character" : "enemy"}/${actor.id}`),
      movement(model) {
        const resource = inspected.get(model.file)?.value.movement(model.armatureName, model.key);
        const reference = references.get(model.file);
        return resource && {...resource, isCurrentAsset:() => reference?.current ?? true};
      },
      invalidate(path) {
        for (const reference of references.values()) {
          if (reference.paths.has(path)) reference.current = false;
        }
      },
      dispose,
    });
  } finally {
    if (!complete) dispose();
  }
}
