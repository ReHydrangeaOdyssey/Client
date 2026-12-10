import {boundary, fail} from "../../shared/io.js";

export async function presentQuestRetirement(pendingByWave, wave, finalWave, present) {
  let pending = pendingByWave.get(wave);
  if (!pending) {
    const retired = JSON.parse(wave.retire_remaining_objects(finalWave));
    if (!retired.ok || retired.value.length === 0) return retired;
    pending = {finalWave, objects:retired.value};
    pendingByWave.set(wave, pending);
  }
  if (pending.finalWave !== finalWave) return fail("Questの終了種別が一致しません。");
  if (typeof present !== "function") return fail("Questの退場表示を完了できませんでした。");
  const presented = await boundary(() => present([...pending.objects]));
  if (presented.ok && presented.value?.ok === false) return presented.value;
  if (presented.ok) pendingByWave.delete(wave);
  return presented;
}
