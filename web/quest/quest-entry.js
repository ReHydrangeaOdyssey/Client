import {boundary, fail, ok} from "../shared/io.js";

export function questBattleEntry({scene, enterScene, currentScene, mount, stageField, display, fieldReadiness}) {
  async function prepareField(wave) {
    const target = currentScene();
    if (target?.scene !== scene) return fail("クエストの画面が更新されました。");
    const prepared = await mount(wave.quest_id(), wave);
    if (prepared.ok && currentScene() !== target) return fail("クエストの画面が更新されました。");
    return prepared;
  }
  return async ({wave}, canEnter, onFailure, continueTransition) => {
    if (!canEnter()) return fail("クエストの開始操作が更新されました。");
    const origin = currentScene();
    const stage = stageField && ((target, current) => stageField(wave, target, () => current() && canEnter()));
    const entered = stage
      ? await (continueTransition ?? enterScene)(scene, undefined, stage)
      : await (continueTransition ?? enterScene)(scene);
    if (!entered.ok) return entered;
    if (continueTransition && entered.value === null) return {...ok(null), noRoute:true};
    const battle = currentScene();
    if (!continueTransition && origin && battle?.scene === scene && battle !== origin) {
      onFailure?.(() => currentScene() === battle ? enterScene(origin.scene) : ok(null));
    }
    if (!stage) {
      const prepared = await prepareField(wave);
      if (!prepared.ok) return prepared;
    }
    return ok({
      ...display,
      replacesWaveField: Boolean(stageField),
      stageRetry: stageField && ((next, isCurrent) => (target, current) =>
        stageField(next, target, () => current() && isCurrent())),
      readiness() {
        const readiness = display.readiness();
        const field = fieldReadiness();
        return {...readiness,
          action_idle:readiness.action_idle && field.action_idle,
          effects_idle:readiness.effects_idle && field.effects_idle,
          living_units_idle:readiness.living_units_idle && field.living_units_idle,
        };
      },
      async restart(next, fieldPrepared = false) {
        const field = fieldPrepared ? ok(null) : await prepareField(next);
        if (!field.ok) return field;
        return display.restart ? display.restart(next) : field;
      },
    });
  };
}

export async function enterQuestSession({acquire, prepare, attach, current, canEnter, activateClock, detachClock, preflight,
  continueTransition}) {
  if (typeof prepare !== "function") return {
    ...fail("この配布にはクエスト戦闘画面の設定がありません。"),
    code:"QUEST_BATTLE_SCENE_NOT_CONFIGURED",
  };
  if (preflight && canEnter()) {
    const checked = await boundary(preflight);
    const ready = checked.ok ? checked.value : checked;
    if (!ready.ok) return ready;
  }
  const acquired = await boundary(() => canEnter()
    ? acquire(canEnter) : fail("クエストの開始操作が更新されました。"));
  if (!acquired.ok || !acquired.value.ok) return acquired.ok ? acquired.value : acquired;
  const session = acquired.value.value;
  let entered = false;
  let restoreScene = null;
  let cleanup;
  let result;
  try {
    result = await boundary(async () => {
      if (!canEnter()) return fail("クエストの開始操作が更新されました。");
      const display = await prepare(session, canEnter, restore => { restoreScene = restore; }, continueTransition);
      if (!display.ok) return display;
      if (display.noRoute) return ok(null);
      if (!current()) return fail("クエストの画面が更新されました。");
      const clock = activateClock(session.wave);
      if (!clock.ok) return clock;
      const controller = attach(session, display.value);
      entered = true;
      return ok(controller);
    });
  } finally {
    if (!entered) {
      cleanup = await boundary(async () => {
        try {
          detachClock(session.wave);
        } finally {
          try {
            session.wave.free();
          } finally {
            await session.storage.release();
          }
        }
      });
    }
  }
  let outcome = result.ok ? result.value : result;
  if (cleanup && !cleanup.ok)
    outcome = {...outcome, ok:false, error:outcome.error ?? cleanup.error, questCleanupError:cleanup.error};
  if (entered || !restoreScene) return outcome;
  const restored = await boundary(restoreScene);
  const recovery = restored.ok ? restored.value : restored;
  if (!recovery.ok) return {...outcome, sceneRecoveryError:recovery.error};
  return recovery.value ? {...outcome, sceneRestored:true} : outcome;
}
