import {fail, ok} from "../shared/io.js";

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

export async function prepareNormalEffect(prepare, type) {
  const prepared = await prepareQuestEffect(prepare, {type, attackEffect:{effect:null}});
  if (!prepared?.ok || typeof prepared.value?.hitTiming !== "function") return prepared;
  return {...prepared,value:{type,...prepared.value.hitTiming()}};
}
