export const QUEST_MOTION = Object.freeze({
  cameraSeconds: 0.20, shakeStepSeconds: 0.03, shakeCycles: 4, shakeDecay: 0.75,
  damageAmplitude: 36, characterScale: 0.8, centerY: 84, headY: 204,
  jumpSeconds: 0.20, jumpHeight: 120, prepareSeconds: 0.20,
  finishSeconds: 0.25, clearMoveSeconds: 1,
});
// Linear interpolation: start + (destination - start) * normalized elapsed time.
export const lerp = (start, destination, p) => start + (destination - start) * p;

