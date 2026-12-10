import {boundary, fail} from "../shared/io.js";
import {generation} from "../data/offline-store.js";
import {readCharacterDisplaySettings, removeCharacterDisplaySelection, saveCharacterDisplaySelection}
  from "./character-display-settings.js";
import {readEnemyDisplaySettings, removeEnemyDisplaySelection, saveEnemyDisplaySelection}
  from "./enemy-display-settings.js";

function replaceChoices(select, rows, placeholder) {
  const previous = select.value;
  if (placeholder) rows = [["", placeholder], ...rows];
  select.replaceChildren(...rows.map(([key, label]) => {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = label;
    return option;
  }));
  if (rows.some(([key]) => key === previous)) select.value = previous;
}

function actorKey(entry) {
  return entry.character_id === undefined ? [entry.quest_id, entry.enemy_id] : [entry.character_id];
}

function restoreKey(entry) {
  return JSON.stringify([entry.structure_ref, entry.structure_sha256, actorKey(entry), entry.orientation]);
}

export function installDisplayModelSettings(panel, {gameAssets, assets, current}) {
  const file = panel.querySelector("[data-model-file]");
  const registration = panel.querySelector("[data-model-registration]");
  const target = panel.querySelector("[data-model-target]");
  const orientation = panel.querySelector("[data-model-orientation]");
  const armature = panel.querySelector("[data-model-armature]");
  const active = panel.querySelector("[data-model-current]");
  const status = panel.querySelector("[role=status]");
  const load = panel.querySelector("[data-model-load]");
  const save = panel.querySelector("[data-model-save]");
  const remove = panel.querySelector("[data-model-remove]");
  let saved = [];
  let eligibleTargets = new Set();
  let models = {};
  let choiceContext = null;
  let busy = false;
  let nextId = 0;
  let disposed = false;
  let visit = 0;
  const visible = () => !disposed && panel.open && current();
  const choicesCurrent = context => context && context.source === gameAssets() &&
    context.revision === context.source.questCatalogRevision && context.dictionary === assets.dictionaryGenerationId;

  function selectedSetting() {
    return saved.find(entry => JSON.stringify(actorKey(entry)) === target.value &&
      orientation.value === entry.orientation);
  }

  function render() {
    const selected = selectedSetting();
    const model = selected && models[selected.structure_ref];
    const supplied = model && model.structure_sha256 === selected.structure_sha256 &&
      model.armatures.includes(selected.armature_name);
    const targetAvailable = eligibleTargets.has(target.value);
    load.disabled = busy || !file.value || !registration.value;
    save.disabled = busy || !targetAvailable || !armature.value;
    remove.disabled = busy || !selected;
    active.textContent = selected
      ? `モデル ${selected.structure_ref}・${selected.armature_name}${!targetAvailable
        ? "（現在の配布データに対象がありません）" : supplied ? "" : "（再供給が必要）"}`
      : "表示モデル未設定";
  }

  async function readChoices(stillCurrent) {
    const source = gameAssets();
    const revision = source.questCatalogRevision;
    const dictionary = assets.dictionaryGenerationId;
    const [characters, enemies, names, paths] = await Promise.all([
      readCharacterDisplaySettings(), readEnemyDisplaySettings(), source.characterChoices(),
      boundary(() => assets.installedModelPaths(stillCurrent)),
    ]);
    if (!stillCurrent()) return;
    const context = {source, revision, dictionary};
    if (!choicesCurrent(context)) return readChoices(stillCurrent);
    choiceContext = context;
    saved = [...characters.selections, ...enemies.selections];
    models = source.activeDisplayModels();
    const actorTargets = [...names.map(({character_id, label}) => [[character_id], label]),
      ...source.enemyDisplayChoices().map(key => [key, `Quest ${key[0]}・敵 ${key[1]}`])];
    const indexed = new Map(actorTargets.map(([key, label]) => [JSON.stringify(key), label]));
    eligibleTargets = new Set(indexed.keys());
    for (const entry of saved) {
      const key = actorKey(entry);
      const encoded = JSON.stringify(key);
      if (!indexed.has(encoded)) indexed.set(encoded, key.length === 1
        ? `Character ID ${key[0]}（設定済み）` : `Quest ${key[0]}・敵 ${key[1]}（設定済み）`);
    }
    replaceChoices(file, paths.ok ? paths.value.sort().map(path => [path, path]) : [],
      paths.ok && paths.value.length === 0 ? "取り込み済みの構造モデルがありません" : "構造モデルを選択");
    replaceChoices(registration, [["new", "新規登録"], ...saved.filter(entry =>
      eligibleTargets.has(JSON.stringify(actorKey(entry)))).map(entry => [
      restoreKey(entry),
      `モデル ${entry.structure_ref}を再供給・${indexed.get(JSON.stringify(actorKey(entry)))}・${entry.orientation}・${entry.armature_name}`,
    ])]);
    replaceChoices(target, [...indexed], "表示対象を選択");
    replaceChoices(armature, Object.entries(models).flatMap(([id, model]) =>
      model.armatures.map(name => [JSON.stringify([id, name]), `モデル ${id}・${name}`])), "Armatureを選択");
    if (!paths.ok) return fail(paths.error);
  }

  async function run(work) {
    if (!visible() || busy) return;
    const started = visit;
    const stillCurrent = () => started === visit && visible();
    busy = true;
    render();
    const result = await boundary(() => work(stillCurrent));
    busy = false;
    if (!stillCurrent()) {
      if (visible()) return run(readChoices);
      return;
    }
    const failure = !result.ok ? result : result.value?.ok === false ? result.value : null;
    status.textContent = failure ? failure.error : "";
    render();
  }

  function changed(work) {
    return run(async stillCurrent => {
      const context = choiceContext;
      const selectionCurrent = () => stillCurrent() && choicesCurrent(context);
      const attempt = selectionCurrent() ? await boundary(() => work(selectionCurrent)) : null;
      const result = attempt?.ok ? attempt.value : attempt;
      if (!stillCurrent()) return result;
      const refresh = await boundary(() => readChoices(stillCurrent));
      const refreshed = refresh.ok ? refresh.value : refresh;
      if (!choicesCurrent(context)) {
        return refreshed?.ok === false ? refreshed : fail("配布データが切り替わりました。表示モデルの対象を選び直してください。");
      }
      return result.ok ? refreshed : result;
    });
  }
  load.onclick = () => changed(async stillCurrent => {
    const path = file.value;
    if (!path) return fail("構造モデルを選択してください。");
    const restore = registration.value !== "new";
    const selected = restore ? saved.find(entry => restoreKey(entry) === registration.value) : null;
    if (restore && (!selected || !eligibleTargets.has(JSON.stringify(actorKey(selected)))))
      return fail("現在の配布データに対応する表示設定を選択してください。");
    let id = selected?.structure_ref;
    if (!restore) {
      const used = new Set([...Object.keys(models).map(Number), ...saved.map(entry => entry.structure_ref)]);
      while (used.has(nextId)) nextId++;
      id = nextId++;
    }
    return gameAssets().loadDisplayModel(id, "./assets/" + path, assets, {
      restore, expectedHash:selected?.structure_sha256, expectedSelection:selected, current:stillCurrent,
    });
  });
  save.onclick = () => changed(async stillCurrent => {
    if (!eligibleTargets.has(target.value) || !armature.value)
      return fail("現在の配布データにある対象と Armature を選択してください。");
    const key = JSON.parse(target.value);
    const [id, name] = JSON.parse(armature.value);
    const direction = orientation.value;
    const epoch = await generation();
    if (!stillCurrent()) return fail("表示設定の画面が変わりました。");
    const source = gameAssets();
    const model = {orientation:direction, structure_ref:Number(id),
      structure_sha256:models[id].structure_sha256, armature_name:name};
    return key.length === 1
      ? saveCharacterDisplaySelection(source, {...model, character_id:key[0]}, epoch, stillCurrent)
      : saveEnemyDisplaySelection(source, {...model, quest_id:key[0], enemy_id:key[1]}, epoch, stillCurrent);
  });
  remove.onclick = () => changed(async stillCurrent => {
    const selected = selectedSetting();
    if (!selected) return fail("解除する表示設定がありません。");
    const key = actorKey(selected);
    const epoch = await generation();
    if (!stillCurrent()) return fail("表示設定の画面が変わりました。");
    const source = gameAssets();
    return key.length === 1
      ? removeCharacterDisplaySelection(source, key[0], selected.orientation, epoch, stillCurrent, selected)
      : removeEnemyDisplaySelection(source, [...key, selected.orientation], epoch, stillCurrent, selected);
  });
  panel.ontoggle = () => {
    visit++;
    choiceContext = null;
    if (!panel.open) file.value = registration.value = target.value = armature.value = "";
    return run(readChoices);
  };
  file.onchange = registration.onchange = target.onchange = orientation.onchange = armature.onchange = render;
  render();
  return () => {
    disposed = true;
    panel.open = false;
    panel.ontoggle = load.onclick = save.onclick = remove.onclick = null;
    file.onchange = registration.onchange = target.onchange = orientation.onchange = armature.onchange = null;
  };
}
