import {fail, ok} from "./io.js";
import {ForegroundClock} from "./quest-clock.js";

export const QUEST_MOTION = Object.freeze({
  cameraSeconds: 0.20, shakeStepSeconds: 0.03, shakeCycles: 4, shakeDecay: 0.75,
  damageAmplitude: 36, characterScale: 0.8, centerY: 84, headY: 204,
  jumpSeconds: 0.20, jumpHeight: 120, prepareSeconds: 0.20,
  finishSeconds: 0.25, clearMoveSeconds: 1,
});
const NORMAL = Object.freeze({x: 0, y: 0, scale: 1});
const ZOOM = Object.freeze({LEFT: {x: 300, y: -50, scale: 1.5}, RIGHT: {x: -100, y: 50, scale: 1.25}});
const BASE = Object.freeze({LEFT: {x: -288, y: 4}, RIGHT: {x: 100, y: -190}, CENTER: {x: -94, y: -93}});
const SHAKE_DIRECTIONS = [[-1, -1], [1, 1], [1, -1], [-1, 1]];
const point = value => value && Number.isFinite(value.x) && Number.isFinite(value.y);
// Linear interpolation: start + (destination - start) * normalized elapsed time.
const lerp = (start, destination, p) => start + (destination - start) * p;

export function formationPosition(gridId, field, centerReversed) {
  if (!Number.isInteger(gridId) || gridId < 1 || gridId > 9 || !Object.hasOwn(BASE, field)
      || (field === "CENTER" && typeof centerReversed !== "boolean")) return fail("invalid field position");
  // i=9-gridId, u=(i%3)-1, v=floor(i/3)-1; reverse only v.
  const i = 9 - gridId;
  const u = i % 3 - 1;
  const reversed = field === "RIGHT" || (field === "CENTER" && centerReversed);
  const v = (Math.floor(i / 3) - 1) * (reversed ? -1 : 1);
  return ok({x: BASE[field].x + 104 * (v - u), y: BASE[field].y + 52 * (u + v)});
}

export function viewOffset(world, origin, size) {
  if (!point(world) || !point(origin) || !Number.isFinite(size?.width) || !Number.isFinite(size?.height)
      || size.width < 0 || size.height < 0) return fail("invalid view offset");
  // Basic offset only: world + view origin + half logical display size.
  return ok({x: world.x + origin.x + size.width / 2, y: world.y + origin.y + size.height / 2});
}

export class QuestPresentation {
  #clock = new ForegroundClock();
  #camera = {...NORMAL};
  #action = null;
  #zoomed = false;
  #characters = new Map();
  get camera() { return {...this.#camera}; }
  setForeground(visible) { this.#clock.setForeground(visible); }
  advance(now) {
    const elapsed = this.#clock.sample(now);
    if (!elapsed.ok) return elapsed;
    this.#advance(elapsed.value);
    return ok(this.camera);
  }
  changeSpeed(now, speed) {
    const elapsed = this.#clock.changeSpeed(now, speed);
    if (!elapsed.ok) return elapsed;
    this.#advance(elapsed.value);
    return ok(null);
  }
  zoom(side, {trickSuppressed = false, bossSuppressed = false} = {}) {
    if (!Object.hasOwn(ZOOM, side)) return fail("invalid zoom side");
    if (this.#zoomed || trickSuppressed || bossSuppressed) return ok(false);
    this.#zoomed = true;
    this.#transition(ZOOM[side]);
    return ok(true);
  }
  returnCamera() { this.#zoomed = false; this.#transition(NORMAL); }
  resetCamera() { this.#action = null; this.#camera = {...NORMAL}; this.#zoomed = false; }
  #transition(destination) {
    this.#action = {elapsed: 0, start: this.camera, targets: [{...destination}], duration: QUEST_MOTION.cameraSeconds};
  }
  shake(amplitude) {
    if (!Number.isFinite(amplitude) || amplitude < 0) return fail("invalid shake amplitude");
    const base = this.camera;
    const targets = [];
    for (let cycle = 0; cycle < QUEST_MOTION.shakeCycles; cycle++) {
      // A(k)=A0*decay^k; targets are relative to the captured base, never accumulated offsets.
      const a = amplitude * QUEST_MOTION.shakeDecay ** cycle;
      for (const [x, y] of SHAKE_DIRECTIONS) targets.push({x: base.x + x * a, y: base.y + y * a, scale: base.scale});
    }
    targets.push(base);
    this.#action = {elapsed: 0, start: base, targets, duration: QUEST_MOTION.shakeStepSeconds};
    return ok(null);
  }
  addCharacter(id, base, {home = base, centerY = QUEST_MOTION.centerY, headY = QUEST_MOTION.headY,
    scale = QUEST_MOTION.characterScale} = {}) {
    if (this.#characters.has(id) || !point(base) || !point(home)
        || ![centerY, headY, scale].every(Number.isFinite) || scale < 0) return fail("invalid character position");
    this.#characters.set(id, {base: {...base}, home: {...home}, destination: {...home}, current: {...home},
      centerY, headY, scale, request: 0, consumed: false, movement: null});
    return ok(null);
  }
  beginRequest(id, request) {
    const character = this.#characters.get(id);
    if (!character || !Number.isSafeInteger(request) || request <= character.request) return fail("stale motion request");
    character.request = request;
    character.consumed = false;
    character.movement = null;
    return ok(null);
  }
  jump(id, request, destination) {
    const character = this.#characters.get(id);
    if (!character || character.request !== request || request === 0 || character.consumed)
      return fail("stale motion event");
    if (!point(destination)) return fail("jump destination required");
    character.consumed = true;
    character.destination = {...destination};
    character.movement = {start: {...character.current}, elapsed: 0};
    return ok(null);
  }
  character(id) {
    const value = this.#characters.get(id);
    if (!value) return fail("unknown character");
    return ok({base: {...value.base}, home: {...value.home}, destination: {...value.destination},
      current: {...value.current}, centerY: value.centerY, headY: value.headY, scale: value.scale});
  }
  clear() { this.resetCamera(); this.#characters.clear(); this.#clock = new ForegroundClock(); }
  #advance(seconds) {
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
    for (const character of this.#characters.values()) {
      const movement = character.movement;
      if (!movement) continue;
      movement.elapsed += seconds;
      const p = Math.min(movement.elapsed / QUEST_MOTION.jumpSeconds, 1);
      // Single jump: linear destination interpolation + 4*height*p*(1-p).
      character.current = {x: lerp(movement.start.x, character.destination.x, p),
        y: lerp(movement.start.y, character.destination.y, p) + 4 * QUEST_MOTION.jumpHeight * p * (1 - p)};
      if (p === 1) character.movement = null;
    }
  }
}
