import {boundary, fail, ok} from "../shared/io.js";

export async function enterQuestSession({acquire, prepare, attach, current, canEnter, activateClock, detachClock}) {
  if (typeof prepare !== "function") return fail("クエストの戦闘画面を準備できません。");
  const acquired = await boundary(() => canEnter()
    ? acquire(canEnter) : fail("クエストの開始操作が更新されました。"));
  if (!acquired.ok || !acquired.value.ok) return acquired.ok ? acquired.value : acquired;
  const session = acquired.value.value;
  let entered = false;
  try {
    const result = await boundary(async () => {
      if (!canEnter()) return fail("クエストの開始操作が更新されました。");
      const display = await prepare(session, canEnter);
      if (!display.ok) return display;
      if (!current()) return fail("クエストの画面が更新されました。");
      const clock = activateClock(session.wave);
      if (!clock.ok) return clock;
      const controller = attach(session, display.value);
      entered = true;
      return ok(controller);
    });
    return result.ok ? result.value : result;
  } finally {
    if (!entered) {
      detachClock(session.wave);
      session.wave.free();
      await session.storage.release();
    }
  }
}
