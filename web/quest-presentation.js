import {fail, ok} from "./io.js";
import {ForegroundClock} from "./quest-clock.js";
import {fieldPosition, fieldPointer, characterOffsets, bodyHit, localZOrder, attackDestination, hitDelay} from "./quest-geometry.js";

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
  #shake = null;
  #target = {...NORMAL};
  #zoomed = false;
  #characters = new Map();
  #lastRequest = 0;
  #visible = true;
  get camera() { return {...this.#camera}; }
  project(world, origin, size) { return fieldPosition(world, origin, size, this.#camera); }
  unproject(field, origin, size) { return fieldPointer(field, origin, size, this.#camera); }
  setForeground(visible) { this.#visible = visible; this.#clock.setForeground(visible); }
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
  addCharacter(id, base, {home = base, centerY = QUEST_MOTION.centerY, headY = QUEST_MOTION.headY,
    scale = QUEST_MOTION.characterScale, mid, top} = {}) {
    if (this.#characters.has(id) || !point(base) || !point(home)
        || ![centerY, headY, scale].every(Number.isFinite) || scale < 0) return fail("invalid character position");
    const offsets = characterOffsets({scale, mid: mid ?? {x: 0, y: centerY}, top: top ?? {x: 0, y: headY}});
    if (!offsets.ok) return offsets;
    this.#characters.set(id, {base: {...base}, home: {...home}, destination: {...home}, current: {...home},
      centerY, headY, scale, offsets: offsets.value, request: 0, consumed: false, movement: null, attack: null, damage: null});
    return ok(null);
  }
  beginRequest(id, request) {
    const character = this.#characters.get(id);
    if (!character || !Number.isSafeInteger(request) || request <= this.#lastRequest) return fail("stale motion request");
    this.#lastRequest = request;
    character.request = request;
    character.consumed = false;
    character.movement = null;
    character.attack = null;
    character.damage = null;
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
      current: {...value.current}, center: {...value.offsets.center}, head: {...value.offsets.head},
      centerY: value.centerY, headY: value.headY, scale: value.scale,
      motion: value.attack?.phase ?? null});
  }
  hitCharacter(id, pointer) {
    const character = this.#characters.get(id);
    return character ? bodyHit(pointer, character.current, character.offsets.center) : fail("unknown character");
  }
  drawOrder(id, flags) {
    const character = this.#characters.get(id);
    return character ? localZOrder(character.current, flags) : fail("unknown character");
  }
  setHome(id, home) {
    const character = this.#characters.get(id);
    if (!character || !point(home)) return fail("invalid character home");
    character.home = {...home}; return ok(null);
  }
  beginAttack(id, request, options) {
    if (!options || typeof options !== "object") return fail("attack display inputs required");
    const active = this.#characters.get(id)?.attack;
    if (active && !["wait", "complete"].includes(active.phase)) return fail("attack display busy");
    const {bossType, type, trayType, targetless, special} = options;
    if (![bossType, type, trayType].every(v => Number.isInteger(v) && v >= 0)
        || typeof targetless !== "boolean" || (!targetless && typeof special !== "boolean")) return fail("attack display inputs required");
    const jumping = bossType < 2 && type !== 4;
    const destination = jumping ? attackDestination(options) : ok(null);
    if (!destination.ok) return destination;
    const accepted = this.beginRequest(id, request);
    if (!accepted.ok) return accepted;
    const second = targetless ? bossType > 1 && trayType > 4 : special;
    this.#characters.get(id).attack = {phase: "attack_in", jumping,
      second: second ? "attack2" : "attack", destination: destination.value, remaining: 0};
    return ok(null);
  }
  cancel(id, request) {
    const character = this.#characters.get(id);
    if (!character || character.request !== request) return fail("stale cancellation");
    character.attack = null; character.movement = null; character.damage = null;
    character.request = 0;
    character.consumed = true;
    return ok(null);
  }
  movementEvent(id, request, motion, event) {
    const character = this.#characters.get(id);
    const attack = character?.attack;
    if (!attack || character.request !== request || attack.phase !== motion
        || !["attack_in", "attack", "attack2", "attack_out", "landing"].includes(motion)) return fail("stale movement event");
    if (![0, 1, 2].includes(event)) return fail("invalid MovementEvent");
    if (event === 0) return ok({completed: false});
    if (motion === "attack_in" || motion === "attack_out") {
      if (attack.jumping) {
        character.consumed = false;
        const result = this.jump(id, request, motion === "attack_in" ? attack.destination : character.home);
        if (!result.ok) return result;
        attack.phase = motion === "attack_in" ? "outbound" : "homebound";
      } else { attack.phase = motion === "attack_in" ? attack.second : "complete"; }
    } else if (motion === "landing") { attack.phase = "wait"; }
    else if (attack.jumping) {
      character.movement = null;
      attack.remaining = QUEST_MOTION.finishSeconds;
      attack.phase = "finish_wait";
    } else { attack.phase = "attack_out"; }
    return ok({completed: attack.phase === "complete" || attack.phase === "wait"});
  }
  continueAttack(id, request) {
    const character = this.#characters.get(id);
    const attack = character?.attack;
    if (!attack || character.request !== request) return fail("stale attack progression");
    if (attack.phase === "await_attack") attack.phase = attack.second;
    else if (attack.phase === "await_return") attack.phase = "attack_out";
    else return fail("attack queue progression not ready");
    return ok(null);
  }
  scheduleDamage(id, request, timing) {
    const character = this.#characters.get(id);
    if (!character || character.request !== request || request === 0) return fail("stale damage request");
    if (character.damage !== null) return fail("damage display already pending");
    const delay = hitDelay(timing);
    if (!delay.ok) return delay;
    character.damage = delay.value; return ok(null);
  }
  takeDamage(id, request, canDisplay) {
    const character = this.#characters.get(id);
    if (!character || character.request !== request || typeof canDisplay !== "boolean") return fail("stale damage request");
    if (character.damage === null || character.damage > 0 || !canDisplay) return ok(false);
    character.damage = null; return ok(true);
  }
  clear() {
    this.resetCamera(); this.#characters.clear();
    this.#clock = new ForegroundClock(); this.#clock.setForeground(this.#visible);
  }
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
    for (const character of this.#characters.values()) {
      if (character.damage !== null) character.damage = Math.max(0, character.damage - seconds);
      if (character.attack?.phase === "finish_wait") {
        character.attack.remaining = Math.max(0, character.attack.remaining - seconds);
        if (character.attack.remaining === 0) character.attack.phase = "await_return";
      }
      const movement = character.movement;
      if (!movement) continue;
      movement.elapsed += seconds;
      const p = Math.min(movement.elapsed / QUEST_MOTION.jumpSeconds, 1);
      // Single jump: linear destination interpolation + 4*height*p*(1-p).
      character.current = {x: lerp(movement.start.x, character.destination.x, p),
        y: lerp(movement.start.y, character.destination.y, p) + 4 * QUEST_MOTION.jumpHeight * p * (1 - p)};
      if (p === 1) {
        character.movement = null;
        if (character.attack?.phase === "outbound") character.attack.phase = "await_attack";
        else if (character.attack?.phase === "homebound") character.attack.phase = "landing";
      }
    }
  }
}
