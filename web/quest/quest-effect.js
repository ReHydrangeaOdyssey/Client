function missingMovement(error) {
  return ["NotFoundError", "MissingMovementError"].includes(error?.name)
    || error?.cause?.name === "NotFoundError";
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
