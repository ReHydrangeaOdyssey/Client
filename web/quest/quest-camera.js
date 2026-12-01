import {fail, ok} from "../shared/io.js";
import {QUEST_MOTION, lerp} from "./quest-motion.js";

const NORMAL = Object.freeze({x: 0, y: 0, scale: 1});
const ZOOM = Object.freeze({LEFT: {x: 300, y: -50, scale: 1.5}, RIGHT: {x: -100, y: 50, scale: 1.25}});
const SHAKE_DIRECTIONS = [[-1, -1], [1, 1], [1, -1], [-1, 1]];

export class QuestCamera {
  #camera = {...NORMAL};
  #action = null;
  #shake = null;
  #target = {...NORMAL};
  #zoomed = false;
  get camera() { return {...this.#camera}; }
  zoom(side, {trickSuppressed = false, bossSuppressed = false} = {}) {
    if (!Object.hasOwn(ZOOM, side)) return fail("invalid zoom side");
    if (this.#zoomed || trickSuppressed || bossSuppressed) return ok(false);
    this.#zoomed = true;
    this.#transition(ZOOM[side]);
    return ok(true);
  }
  attackZoom({trayType, multipleBosses, zoomLeft, enemy, suppressZoom, trickFlags}) {
    if (!Number.isInteger(trayType) || !Number.isSafeInteger(trickFlags) || trickFlags < 0
        || ![multipleBosses, zoomLeft, enemy, suppressZoom].every(v => typeof v === "boolean")) return fail("zoom inputs required");
    if (trayType < 5 || multipleBosses) return ok(false);
    return this.zoom(zoomLeft ? "LEFT" : "RIGHT", {trickSuppressed: trickFlags !== 0, bossSuppressed: enemy && suppressZoom});
  }
  damageShake(classification, flags) {
    if (!Number.isInteger(classification) || !Number.isSafeInteger(flags) || flags < 0) return fail("damage shake inputs required");
    return classification > 4 && (Math.floor(flags / 64) % 2 === 1) ? this.shake(QUEST_MOTION.damageAmplitude) : ok(false);
  }
  returnCamera() {
    if (!this.#zoomed) return ok(false);
    this.#zoomed = false; this.#transition(NORMAL); return ok(true);
  }
  resetCamera() { this.#action = null; this.#shake = null; this.#target = {...NORMAL}; this.#camera = {...NORMAL}; this.#zoomed = false; }
  #transition(destination) {
    this.#shake = null;
    this.#target = {...destination};
    this.#action = {elapsed: 0, start: this.camera, targets: [{...destination}], duration: QUEST_MOTION.cameraSeconds};
  }
  shake(amplitude) {
    if (!Number.isFinite(amplitude) || amplitude < 0) return fail("invalid shake amplitude");
    const base = {...this.#target};
    const targets = [];
    for (let cycle = 0; cycle < QUEST_MOTION.shakeCycles; cycle++) {
      // A(k)=A0*decay^k; targets are relative to the captured base, never accumulated offsets.
      const a = amplitude * QUEST_MOTION.shakeDecay ** cycle;
      for (const [x, y] of SHAKE_DIRECTIONS) targets.push({x: base.x + x * a, y: base.y + y * a, scale: base.scale});
    }
    targets.push(base);
    this.#shake = {elapsed: 0, start: this.camera, targets, duration: QUEST_MOTION.shakeStepSeconds};
    return ok(null);
  }
  advance(seconds) {
    const action = this.#action;
    if (action) {
      action.elapsed += seconds;
      const index = Math.min(Math.floor(action.elapsed / action.duration), action.targets.length - 1);
      const p = Math.min((action.elapsed - index * action.duration) / action.duration, 1);
      const start = index === 0 ? action.start : action.targets[index - 1];
      const end = action.targets[index];
      this.#camera = {x: lerp(start.x, end.x, p), y: lerp(start.y, end.y, p), scale: lerp(start.scale, end.scale, p)};
      if (action.elapsed >= action.duration * action.targets.length) this.#action = null;
    }
    const shake = this.#shake;
    if (shake) {
      shake.elapsed += seconds;
      const index = Math.min(Math.floor(shake.elapsed / shake.duration), shake.targets.length - 1);
      const p = Math.min((shake.elapsed - index * shake.duration) / shake.duration, 1);
      const start = index === 0 ? shake.start : shake.targets[index - 1];
      const end = shake.targets[index];
      // Web update policy: evaluate zoom first, then shake Position on the same layer.
      // The source engine's overlap ordering is unspecified; Scale continues independently.
      this.#camera.x = lerp(start.x, end.x, p);
      this.#camera.y = lerp(start.y, end.y, p);
      if (shake.elapsed >= shake.duration * shake.targets.length) this.#shake = null;
    }
  }
}
