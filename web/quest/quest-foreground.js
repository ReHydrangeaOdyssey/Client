export function installQuestForeground(runtime, audio, {cancelGestures, showError}) {
  const lifecycle = new AbortController();
  let foregroundSerial = 0;
  let pagePresent = true;

  async function foreground(value) {
    const serial = ++foregroundSerial;
    runtime.gameAssets.setQuestForeground(value);
    runtime.questPresentation.setForeground(value);
    if (!value) {
      cancelGestures();
      runtime.questVoice.setForeground(false);
    }
    try {
      await audio.setForeground(value);
    } catch (error) {
      if (!lifecycle.signal.aborted && serial === foregroundSerial)
        showError(error, "音声を再生できませんでした。", "AUDIO_PLAYBACK_FAILED");
    }
    if (!lifecycle.signal.aborted && serial === foregroundSerial) runtime.questVoice.setForeground(value);
  }

  const {signal} = lifecycle;
  document.addEventListener("visibilitychange", () => foreground(pagePresent && !document.hidden), {signal});
  window.addEventListener("pagehide", () => {
    pagePresent = false;
    foreground(false);
  }, {signal});
  window.addEventListener("pageshow", () => {
    pagePresent = true;
    foreground(!document.hidden);
  }, {signal});
  void foreground(!document.hidden);
  return () => lifecycle.abort();
}
