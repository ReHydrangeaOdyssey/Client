import {boundary, fail, ok} from "../shared/io.js";

function missingMovement(error) {
  if (error?.supportCode?.startsWith("ASSET_DICTIONARY_")) return false;
  return ["NotFoundError", "MissingMovementError"].includes(error?.name)
    || error?.cause?.name === "NotFoundError";
}

export async function startNormalEffect({selection, load, start, current}) {
  if (!selection.ok) return selection;
  if (selection.value.reuse) return fail("再利用する攻撃エフェクトが指定されていません。");
  for (const name of [selection.value.effect, selection.value.fallback]) {
    if (!current()) return fail("Questの演出先が更新されました。");
    const prepared = await prepareQuestEffect(async () => ok(await load(name)), null);
    const effect = prepared.value;
    if (!effect) continue;
    let started = false;
    try {
      if (!current()) return fail("Questの演出先が更新されました。");
      if (typeof effect.hitTiming !== "function") return fail("攻撃エフェクトのアーマチュアが必要です。");
      const timing = effect.hitTiming();
      const result = await start(effect, name, current);
      if (!result.ok) return result;
      started = true;
      return ok({attackEffect:{effect:name,timing}});
    } finally {
      if (!started) effect.dispose();
    }
  }
  return {...fail("攻撃エフェクトがありません。"), kind:"missing"};
}

export async function prepareQuestEffect(prepare, fallback) {
  const missing = () => ({ok:true, value:fallback, effectMissing:true});
  try {
    const result = await prepare();
    return result?.ok === false && (result.kind === "missing" || missingMovement(result))
      ? missing() : result;
  } catch (error) {
    if (missingMovement(error)) return missing();
    throw error;
  }
}

export async function prepareQuestNormalEffects(wave, {gameAssets, assets, current}) {
  const plan = gameAssets.questNormalEffects(wave);
  if (!plan.ok) return plan;
  const {primary, fallback} = plan.value;
  const effects = new Map();
  const stale = () => fail("クエストの攻撃エフェクト準備が失効しました。");
  const dispose = (release = () => {}) => {
    for (const effect of effects.values()) {
      if (!effect) continue;
      for (const image of effect.images) release(image);
      effect.dispose();
    }
    effects.clear();
  };
  const load = async name => {
    if (!current()) return stale();
    const attempt = await boundary(() => prepareQuestEffect(async () => ok(await assets.attackEffect(name)), null));
    const result = attempt.ok ? attempt.value : attempt;
    if (!result.ok) return result;
    const effect = result.value;
    effects.set(name, effect);
    if (!current()) return stale();
    if (effect && typeof effect.hitTiming !== "function")
      return fail("攻撃エフェクトのアーマチュアが必要です: " + name);
    if (effect) return boundary(() => effect.hitTiming());
    return ok(null);
  };
  let ready = false;
  try {
    for (const name of primary) {
      const loaded = await load(name);
      if (!loaded.ok) return loaded;
    }
    if ([...effects.values()].some(effect => !effect) && !effects.has(fallback)) {
      const loaded = await load(fallback);
      if (!loaded.ok) return loaded;
    }
    ready = true;
    return ok({
      borrow(name) {
        if (!effects.has(name)) throw new Error("準備済みの攻撃エフェクトに含まれていません: " + name);
        const effect = effects.get(name);
        return effect ? {...effect, images:[], dispose() {}} : null;
      },
      dispose,
    });
  } finally {
    if (!ready) dispose();
  }
}

export async function prepareNormalEffect(prepare, type) {
  const prepared = await prepareQuestEffect(prepare, {type, attackEffect:{effect:null}});
  if (!prepared?.ok || typeof prepared.value?.hitTiming !== "function") return prepared;
  return {...prepared,value:{type,...prepared.value.hitTiming()}};
}
