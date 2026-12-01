import {fail, ok} from "../shared/io.js";

const BODY_RADIUS_SQUARED = 9216;
const FACE_RADIUS_SQUARED = 14400;
const point = p => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function validTransform(origin, size, camera) {
  return point(origin) && point(camera) && Number.isFinite(camera.scale) && camera.scale !== 0
    && Number.isFinite(size?.width) && Number.isFinite(size?.height) && size.width > 0 && size.height > 0;
}

export function fieldPosition(world, origin, size, camera) {
  if (!point(world) || !validTransform(origin, size, camera)) return fail("invalid field transform");
  // F = T + A + scale * (P + O); field coordinates retain upward-positive Y.
  return ok({x: camera.x + size.width / 2 + camera.scale * (world.x + origin.x),
    y: camera.y + size.height / 2 + camera.scale * (world.y + origin.y)});
}

export function fieldPointer(field, origin, size, camera) {
  if (!point(field) || !validTransform(origin, size, camera)) return fail("invalid field inverse");
  // P = (F - T - A) / scale - O; caller first removes the parent/Viewport transform.
  return ok({x: (field.x - camera.x - size.width / 2) / camera.scale - origin.x,
    y: (field.y - camera.y - size.height / 2) / camera.scale - origin.y});
}

export function characterOffsets({scale = 0.8, mid = {x: 0, y: 84}, top = {x: 0, y: 204}} = {}) {
  if (!Number.isFinite(scale) || scale < 0 || !point(mid) || !point(top)) return fail("invalid bone offset");
  // Bone offsets are scaled once; only the center truncates toward zero.
  return ok({center: {x: Math.trunc(mid.x * scale), y: Math.trunc(mid.y * scale)},
    head: {x: top.x * scale, y: top.y * scale}});
}

export function armatureAnchor(bounds) {
  if (!point(bounds) || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width < 0 || bounds.height < 0) return fail("invalid armature bounds");
  // Offset=(-bx,-by); normalized anchor divides each axis by its nonzero extent.
  return ok({offset: {x: -bounds.x, y: -bounds.y},
    anchor: bounds.width !== 0 && bounds.height !== 0
      ? {x: -bounds.x / bounds.width, y: -bounds.y / bounds.height} : null});
}

export function localZOrder(position, {sideFlag, dead = false, state, bossType} = {}) {
  if (!point(position) || typeof sideFlag !== "boolean" || !Number.isInteger(state)
      || !Number.isInteger(bossType)) return fail("draw ordering inputs required");
  if (dead) return ok(null);
  // Priority uses current local root position, before camera projection.
  const py = clamp(900 - Math.trunc(position.y), 0, 1079);
  const px = clamp(Math.trunc((Math.trunc(position.x) + 160) / 16), 0, 99);
  const priority = state === 2 && bossType > 1 ? 1080000 : 10 * (100 * py + px);
  return ok(priority > 0 ? (sideFlag ? 1300002 : 1300001) + priority : null);
}

export function bodyHit(pointer, position, center) {
  if (!point(pointer) || !point(position) || !point(center)) return fail("invalid hit coordinates");
  // Squared distance to the scale-adjusted center, inclusive radius 96.
  const distance = (pointer.x - position.x - center.x) ** 2 + (pointer.y - position.y - center.y) ** 2;
  return ok(distance <= BODY_RADIUS_SQUARED ? distance : -1);
}

export function nearestFace(pointer, targets) {
  if (!point(pointer) || !Array.isArray(targets) || targets.some(t => !point(t.position))) return fail("invalid face targets");
  let nearest = null;
  let distance = FACE_RADIUS_SQUARED;
  for (const target of targets) {
    const candidate = (pointer.x - target.position.x) ** 2 + (pointer.y - target.position.y) ** 2;
    // Strict radius 120; ties retain the explicit incoming target order.
    if (candidate < distance) { distance = candidate; nearest = target.id; }
  }
  return ok(nearest);
}

export function attackDestination({type, hasTarget, gridAxis, targetFlags, followUp = false}) {
  if (!Number.isInteger(type) || typeof hasTarget !== "boolean") return fail("attack type/target required");
  let d = 0;
  if (hasTarget && (type === 2 || (type === 3 && followUp))) {
    if (!Number.isInteger(gridAxis) || gridAxis < 0 || gridAxis > 2) return fail("target grid axis required");
    d = gridAxis - 1;
  } else if (hasTarget && type === 3) {
    if (!Number.isSafeInteger(targetFlags) || targetFlags < 0) return fail("target flags required");
    d = targetFlags % 2 === 1 ? 0.5 : -0.5;
  }
  // Destination is CENTER + (-104*d, 52*d), never the mean target location.
  return ok({x: -94 - 104 * d, y: -93 + 52 * d});
}

export function hitDelay({type, sideFlag, gx, gy, start, span, spanFlip, flipped}) {
  if (!Number.isInteger(type) || typeof sideFlag !== "boolean" || typeof flipped !== "boolean"
      || ![start, span, spanFlip].every(v => Number.isFinite(v) && v >= 0)) return fail("hit timing inputs required");
  let coefficient = 0;
  if (type === 1 || type === 4) {
    if (!Number.isInteger(gx) || gx < 0 || gx > 2) return fail("GX required");
    coefficient = sideFlag ? gx : 2 - gx;
  } else if (type === 2) {
    if (!Number.isInteger(gy) || gy < 0 || gy > 2) return fail("GY required");
    coefficient = gy;
  } else { return ok(start); }
  // Display delay = start + chosen span * directional target-order coefficient.
  return ok(start + (flipped ? spanFlip : span) * (flipped ? 2 - coefficient : coefficient));
}
