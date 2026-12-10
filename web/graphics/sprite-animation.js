import {rustCore} from "../shared/rust-core.js";

export function parseExportJson(bytes) {
  const parsed = JSON.parse(rustCore().parse_export_json(new Uint8Array(bytes)));
  if (!parsed.ok) throw new Error(parsed.error);
  const result = parsed.value;
  if (result.kind === "widget") return result;
  result.armatures = new Map(result.armatures.map(a => {
    a.ordered = a.order.map(index => a.bones[index]);
    a.bones = new Map(a.bones.map(b => [b.name, b]));
    a.movements = new Map(a.movements.map(m => [m.name, {...m, timelines:new Map(m.timelines)}]));
    delete a.order;
    return [a.name, a];
  }));
  result.textures = new Map(result.textures.map(t => [t.name, t]));
  return result;
}
function evaluate(method, args) {
  const result = JSON.parse(rustCore().animation(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export const multiply = (parent, local) => evaluate("multiply", [parent, local]);
export function multiplyBatch(pairs) {
  const matrixSize = 6;
  const packed = new Float64Array(pairs.length * matrixSize * 2);
  let offset = 0;
  for (const pair of pairs) {
    if (pair.length !== 2) throw new Error("Invalid affine matrix batch");
    for (const matrix of pair) {
      if (!Array.isArray(matrix) || matrix.length !== matrixSize) throw new Error("Invalid affine matrix");
      for (const value of matrix) {
        if (!Number.isFinite(value)) throw new Error("Invalid animation number");
        packed[offset++] = value === 0 ? 0 : value;
      }
    }
  }
  const result = rustCore().multiply_affine_batch(packed);
  return pairs.map((_, index) => Array.from(
    result.subarray(index * matrixSize, (index + 1) * matrixSize),
    value => Number.isFinite(value) ? value : null,
  ));
}
export const matrix = value => evaluate("matrix", [value]);
export const easing = (code, ratio) => evaluate("easing", [code, ratio]);
export const sample = (frames, at) => evaluate("sample", [frames, at]);
export function hitTiming(armature) {
  const result=JSON.parse(rustCore().animation_assets("hitTiming",JSON.stringify([[...armature.movements.values()]])));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
export function pose(armature, movement, elapsed) {
  const result = evaluate("pose", [{ordered:armature.ordered,order:[...armature.bones.keys()]},
    {...movement,timelines:Object.fromEntries(movement.timelines)},elapsed]);
  return {...result,draw:result.draw.map(({boneIndex,displayIndex,...item}) => {
    const bone = armature.ordered[boneIndex];
    return {...item,bone,display:bone.displays[displayIndex]};
  })};
}
