import {fail} from "../shared/io.js";

export async function presentQuestSkill(skill, {prepareEffect, scheduleHits, finish, current, waitForForeground}) {
  if (!current()) return fail("Questの演出先が更新されました。");
  const prepared = await prepareEffect(skill);
  if (!prepared.ok) return prepared;
  if (!current()) return fail("Questの演出先が更新されました。");
  if (waitForForeground) await waitForForeground();
  if (!current()) return fail("Questの演出先が更新されました。");
  if (skill.hits.length) {
    const scheduled = scheduleHits(skill, prepared.value);
    if (!scheduled.ok) return scheduled;
  }
  return finish(skill);
}
