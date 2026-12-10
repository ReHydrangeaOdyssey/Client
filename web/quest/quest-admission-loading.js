import {boundary, fail, ok} from "../shared/io.js";

const QUEST_LOADING_MIN_MS = 1000;
const QUEST_LOADING_TIMEOUT_MS = 60_000;

export function questAdmissionLoading({runtime, enterScene, authorization, setStatus, reportTimeout,
  now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout}) {
  let busy = false;
  return async ({origin, continueTransition, current, prepare}) => {
    if (busy || !current() || runtime.active !== origin) return fail("クエストの開始処理中です。");
    busy = true;
    try {
      const entered = continueTransition
        ? await continueTransition("loading", authorization)
        : await enterScene("loading");
      if (!entered.ok) return entered;
      if (entered.value === null) return {...entered, noRoute:true};
      const loading = runtime.active;
      const controller = new AbortController();
      const started = now();
      const elapsed = () => now() - started;
      let stage = "戦闘画面を検証中";
      let timeout;
      const expire = () => {
        if (timeout || elapsed() < QUEST_LOADING_TIMEOUT_MS) return timeout;
        const message = `クエストの準備が時間内に終わりませんでした（${stage}）。安全な停止を確認しています。`;
        timeout = {...fail(message), code:"QUEST_LOADING_TIMEOUT", userMessage:message};
        controller.abort();
        if (current()) {
          setStatus(message);
          reportTimeout(timeout);
        }
        return timeout;
      };
      const valid = () => !expire() && current() && runtime.active === loading;
      const timer = schedule(expire, QUEST_LOADING_TIMEOUT_MS);
      const setStage = message => {
        if (!valid()) return;
        stage = message;
        setStatus(message);
      };
      const waitMinimum = async () => {
        // Remaining display time = required minimum minus monotonic time already elapsed.
        while (elapsed() < QUEST_LOADING_MIN_MS)
          await new Promise(resolve => schedule(resolve, Math.ceil(QUEST_LOADING_MIN_MS - elapsed())));
      };
      setStage(stage);
      let admitted = false;
      let battle;
      try {
        const beforeDeadline = () => !expire();
        const attempt = await boundary(() => prepare({
          origin, valid, beforeDeadline, setStage, waitMinimum, signal:controller.signal,
          trackBattle: scene => { battle = scene; },
        }));
        const result = attempt.ok ? attempt.value : attempt;
        if (result.ok && runtime.active !== loading) {
          admitted = true;
          return result;
        }
        await waitMinimum();
        const expired = expire();
        const failure = expired ? {...result, ...expired} : result;
        if (current() && (runtime.active === loading || (battle && runtime.active === battle)) &&
            !failure.questCleanupError) {
          const restore = await boundary(() => enterScene(origin.scene));
          const restored = restore.ok ? restore.value : restore;
          return restored.ok ? {...failure, sceneRestored:true}
            : {...failure, sceneRecoveryError:restored.error};
        }
        return failure;
      } finally {
        cancel(timer);
        if (!admitted) controller.abort();
        if (current()) setStatus("");
      }
    } finally {
      busy = false;
    }
  };
}

export function waitForQuestAdmissionStage(stage, {valid, waitMinimum, signal}) {
  const staged = async (target, current) => {
    const active = () => current() && valid();
    if (!active()) return fail("クエストの開始操作が失効しました。");
    const prepared = stage ? await stage(target, active) : ok(null);
    if (!prepared.ok) return prepared;
    await waitMinimum();
    if (active()) return {...prepared, canCommit:active};
    prepared.value?.dispose();
    return fail("クエストの開始操作が失効しました。");
  };
  return Object.assign(staged, {signal});
}
