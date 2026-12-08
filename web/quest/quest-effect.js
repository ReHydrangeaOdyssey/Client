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
