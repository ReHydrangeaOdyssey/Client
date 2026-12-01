import "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {parseExportJson, pose, easing} from "../web/graphics/sprite-animation.js";

const fixture = () => ({armature_data:[{name:"body",bone_data:[
  {name:"child",parent:"root",x:10,display_data:[{name:"child.png"}]},
  {name:"root",x:100,display_data:[{name:"root.png"}]},
]}],animation_data:[{name:"body",mov_data:[{name:"walk",dr:10,mov_bone_data:[
  {name:"root",frame_data:[{fi:0,x:0},{fi:10,x:100}]},
]}]}]});
const parse = value => parseExportJson(new TextEncoder().encode(JSON.stringify(value)));

test("Rust armatures preserve parent evaluation and original draw order", () => {
  const model = parse(fixture()), body = model.armatures.get("body");
  assert.deepEqual(body.ordered.map(b => b.name), ["root","child"]);
  const result = pose(body, body.movements.get("walk"), 5 / 60);
  assert.deepEqual(result.draw.map(d => d.bone.name), ["child","root"]);
  assert.equal(result.draw[0].matrix[4], 160);
  assert.equal(result.draw[1].matrix[4], 150);
  assert.equal(result.draw[0].display, body.bones.get("child").displays[0]);
  assert.equal(result.finished, false);
  const end = pose(body, body.movements.get("walk"), 1);
  assert.equal(end.finished, true);
  assert.equal(end.draw[1].matrix[4], 190);
});

test("Rust parsing rejects cycles and duplicate frames before publication", () => {
  const cyclic = fixture(); cyclic.armature_data[0].bone_data[1].parent = "child";
  assert.throws(() => parse(cyclic), /Cyclic/);
  const duplicate = fixture(); duplicate.animation_data[0].mov_data[0].mov_bone_data[0].frame_data[1].fi = 0;
  assert.throws(() => parse(duplicate), /Duplicate/);
  assert.equal(easing(4,0.5),0.25);
  assert.equal(easing(6,0.5),0.5);
  assert.equal(easing(99,0.3),0.3);
});
