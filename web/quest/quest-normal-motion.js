import {boundary, ok} from "../shared/io.js";

const movements = new Set(["attack_in", "attack", "attack2", "attack_out", "landing"]);

function value(result) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export async function presentNormalMotion(presentation, visuals, actor, options, {
  nextFrame, canContinue, secondStage, signal,
}) {
  const presented = await boundary(async () => {
    signal.throwIfAborted();
    const id = actor.instance_id;
    const request = value(presentation.startNormalAttack(id, options));
    let playing = null;
    for (;;) {
      signal.throwIfAborted();
      const {motion: phase} = value(presentation.character(id));
      if (phase === "complete" || phase === "wait") return;
      if (phase === null) throw new Error("通常攻撃の演出が終了しました。");
      if ((phase === "await_attack" || phase === "await_return") && canContinue(phase)) {
        value(presentation.continueAttack(id, request));
        continue;
      }
      if (movements.has(phase) && playing !== phase) {
        if (phase === "attack" || phase === "attack2") {
          const struck = await secondStage({id, request, name:phase});
          if (struck?.ok === false) value(struck);
          signal.throwIfAborted();
        }
        value(await visuals.playMovement({id, request, name:phase}));
        playing = phase;
      }
      await nextFrame(signal);
    }
  });
  return presented.ok ? ok(null) : presented;
}

export function presentNormalAction(presentation, visuals, actor, plan, applyHit, options, {
  nextFrame, canContinue, prepareEffect, onConfirmedHits, signal,
}) {
  return presentNormalMotion(presentation, visuals, actor, options, {
    nextFrame, canContinue, signal,
    async secondStage(movement) {
      const timing = value(await prepareEffect(movement, plan));
      await nextFrame(signal);
      signal.throwIfAborted();
      const hits = value(presentation.applyPreparedNormalHits(plan, applyHit, () => timing));
      onConfirmedHits?.(hits);
    },
  });
}
