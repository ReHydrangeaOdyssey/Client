import {rustCore} from "../shared/rust-core.js";

export function object(value,label="object") {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid "+label);return value;
}
export function list(value){if(value==null)return [];if(!Array.isArray(value))throw new Error("Invalid collection");return value;}
export function number(value,fallback=0){if(value===undefined)return fallback;if(typeof value!=="number"||!Number.isFinite(value))throw new Error("Invalid animation number");return value;}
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
export const matrix = value => evaluate("matrix", [value]);
export const easing = (code, ratio) => evaluate("easing", [code, ratio]);
export const sample = (frames, at) => evaluate("sample", [frames, at]);
export function pose(armature, movement, elapsed) {
  const result = evaluate("pose", [{ordered:armature.ordered,order:[...armature.bones.keys()]},
    {...movement,timelines:Object.fromEntries(movement.timelines)},elapsed]);
  return {...result,draw:result.draw.map(({boneIndex,displayIndex,...item}) => {
    const bone = armature.ordered[boneIndex];
    return {...item,bone,display:bone.displays[displayIndex]};
  })};
}
