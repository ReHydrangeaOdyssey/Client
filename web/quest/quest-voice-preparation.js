import {reportError} from "../shared/error-log.js";
import {boundary, fail, ok} from "../shared/io.js";

export async function prepareQuestVoices(wave, {gameAssets, assets, current, signal}) {
  const planned = gameAssets.questVoiceReferences(wave);
  if (!planned.ok) return planned;
  const voices = new Map();
  const dispose = () => {
    for (const resource of voices.values()) resource?.dispose();
    voices.clear();
  };
  let prepared = false;
  try {
    for (const reference of planned.value) {
      if (!current()) return fail("クエストの音声準備が失効しました。");
      const decoded = await boundary(() => assets.voice(reference, {persistKey:false, signal}));
      voices.set(reference, decoded.ok ? decoded.value : null);
      if (!current()) return fail("クエストの音声準備が失効しました。");
      if (!decoded.ok) {
        reportError(decoded.exception?.supportCode ?? "QUEST_VOICE_FAILED", {
          component:"quest", operation:"prepare_voice", exception:decoded.exception,
          detail:{quest_id:wave.quest_id(), reference, diagnostic:decoded.error},
        });
      }
    }
    prepared = true;
    return ok({voices, dispose});
  } finally {
    if (!prepared) dispose();
  }
}
