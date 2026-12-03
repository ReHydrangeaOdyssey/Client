import "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {QuestPresentation} from "../web/quest/quest-presentation.js";
import {fieldPosition, fieldPointer, characterOffsets, armatureAnchor, localZOrder,
  bodyHit, nearestFace, attackDestination, hitDelay} from "../web/quest/quest-geometry.js";

const origin = {x: 0, y: 0};
const size = {width: 1280, height: 720};
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("normal attack Voice uses pre-hit combo before tray type", () => {
  for (const [comboCount, expected] of [
    [0, [15,15,15,15,17,17,17]],
    [1, [15,15,15,15,17,17,17]],
    [2, [16,16,16,16,16,16,16]],
    [8, [16,16,16,16,16,16,16]],
  ]) {
    const view = new QuestPresentation();
    for (let trayType=1;trayType<=7;trayType++) {
      view.addCharacter(trayType, origin);
      view.beginRequest(trayType, trayType);
      const result=view.normalAttackVoice(trayType,trayType,{side:"RIGHT",characterId:1001,comboCount,trayType,prologue:false});
      assert.deepEqual(result.value,{voiceNumber:expected[trayType-1],reference:`voice/vo_char_1001_0${expected[trayType-1]}_hca.hca`});
    }
  }
});

test("attack Voice suppression is per character and survives subsequent requests", () => {
  const view=new QuestPresentation();
  const input={side:"RIGHT",characterId:7,comboCount:0,trayType:4,prologue:true};
  assert.equal(view.normalAttackVoice(1,1,input).value,null);
  view.addCharacter(1,origin); view.addCharacter(2,origin);
  view.beginRequest(1,1); view.beginRequest(2,2);
  assert.equal(view.normalAttackVoice(1,1,{...input,side:"LEFT"}).value,null);
  assert.equal(view.normalAttackVoice(1,1,{...input,comboCount:-1}).ok,false);
  assert.equal(view.normalAttackVoice(1,1,input).value.reference,"voice/prologue_char_0007_015_hca.hca");
  // No playback acknowledgement is sent: even a missing sound must suppress the next request.
  view.beginRequest(1,3);
  assert.equal(view.normalAttackVoice(1,1,{...input,comboCount:2}).ok,false);
  assert.equal(view.normalAttackVoice(1,3,input).value,null);
  assert.equal(view.normalAttackVoice(2,2,input).value.voiceNumber,15);
  assert.equal(view.normalAttackVoice(1,3,{...input,comboCount:2}).value.voiceNumber,16);
  assert.equal(view.normalAttackVoice(1,3,input).value.voiceNumber,15);
});

test("field anchor projection and inverse use the same transform", () => {
  const world = {x: -288, y: 4};
  for (const [camera, expected] of [
    [{x: 0, y: 0, scale: 1}, {x: 352, y: 364}],
    [{x: 300, y: -50, scale: 1.5}, {x: 508, y: 316}],
    [{x: -100, y: 50, scale: 1.25}, {x: 180, y: 415}],
  ]) {
    assert.deepEqual(fieldPosition(world, origin, size, camera).value, expected);
    assert.deepEqual(fieldPointer(expected, origin, size, camera).value, world);
  }
  const offset = {x: 17, y: -11};
  const camera = {x: 12, y: 20, scale: 1.25};
  assert.deepEqual(fieldPointer(fieldPosition(world, offset, size, camera).value, offset, size, camera).value, world);
  assert.equal(fieldPointer(origin, origin, size, {x: 0, y: 0, scale: 0}).ok, false);
});

test("bone offsets scale once and body/face boundaries differ", () => {
  const offsets = characterOffsets().value;
  assert.equal(offsets.center.y, 67);
  near(offsets.head.y, 163.2);
  assert.equal(characterOffsets({mid: {x: -2, y: -3}}).value.center.y, -2);
  assert.equal(bodyHit({x: 96, y: 67}, origin, offsets.center).value, 9216);
  assert.equal(bodyHit({x: 96.01, y: 67}, origin, offsets.center).value, -1);
  assert.equal(nearestFace(origin, [{id: 1, position: {x: 120, y: 0}}]).value, null);
  assert.equal(nearestFace(origin, [{id: 1, position: {x: 100, y: 0}}, {id: 2, position: {x: 99, y: 0}}]).value, 2);
  assert.deepEqual(armatureAnchor({x: -10, y: -20, width: 100, height: 200}).value.anchor, {x: 0.1, y: 0.1});
  assert.equal(armatureAnchor({x: 0, y: 0, width: 0, height: 10}).value.anchor, null);
});

test("Z priority uses local position, side flag and explicit boss state", () => {
  const flags = {sideFlag: false, state: 0, bossType: 1};
  assert.equal(localZOrder(origin, flags).value, 2200101);
  assert.equal(localZOrder(origin, {...flags, sideFlag: true}).value, 2200102);
  assert.equal(localZOrder(origin, {...flags, state: 2, bossType: 2}).value, 2380001);
  assert.equal(localZOrder(origin, {...flags, dead: true}).value, null);
  assert.equal(localZOrder({x: -1000, y: 2000}, flags).value, null);
});

test("attack destination uses the supplied first target, not target averaging", () => {
  for (const [axis, expected] of [[0, {x: 10, y: -145}], [1, {x: -94, y: -93}], [2, {x: -198, y: -41}]]) {
    assert.deepEqual(attackDestination({type: 2, hasTarget: true, gridAxis: axis}).value, expected);
    assert.deepEqual(attackDestination({type: 3, followUp: true, hasTarget: true, gridAxis: axis}).value, expected);
  }
  assert.deepEqual(attackDestination({type: 3, hasTarget: true, targetFlags: 0}).value, {x: -42, y: -119});
  assert.deepEqual(attackDestination({type: 3, hasTarget: true, targetFlags: 1}).value, {x: -146, y: -67});
  assert.deepEqual(attackDestination({type: 2, hasTarget: false}).value, {x: -94, y: -93});
  assert.equal(attackDestination({type: 2, hasTarget: true}).ok, false);
});

test("shake replaces only shake and returns to saved zoom target", () => {
  const view = new QuestPresentation();
  view.advance(0);
  view.zoom("LEFT");
  view.advance(100);
  view.shake(36);
  view.advance(130);
  near(view.camera.x, 264); near(view.camera.y, -86); near(view.camera.scale, 1.325);
  view.advance(610);
  assert.deepEqual(view.camera, {x: 300, y: -50, scale: 1.5});
  view.shake(10);
  view.returnCamera();
  view.advance(710);
  near(view.camera.x, 150);
  assert.equal(view.returnCamera().value, false);
  view.advance(810);
  assert.deepEqual(view.camera, {x: 0, y: 0, scale: 1});
  view.shake(36); view.resetCamera(); view.advance(1000);
  assert.deepEqual(view.camera, {x: 0, y: 0, scale: 1});
});

test("zoom and damage shake require the specified display flags", () => {
  const view = new QuestPresentation();
  const flags = {trayType: 5, multipleBosses: false, zoomLeft: true, enemy: false, suppressZoom: false, trickFlags: 0};
  assert.equal(view.attackZoom({...flags, trayType: 4}).value, false);
  assert.equal(view.attackZoom({...flags, multipleBosses: true}).value, false);
  assert.equal(view.attackZoom({...flags, trickFlags: 1}).value, false);
  assert.equal(view.attackZoom({...flags, enemy: true, suppressZoom: true}).value, false);
  assert.equal(view.attackZoom(flags).value, true);
  assert.equal(view.attackZoom(flags).value, false);
  assert.equal(view.damageShake(4, 64).value, false);
  assert.equal(view.damageShake(5, 0).value, false);
  assert.equal(view.damageShake(5, 64).ok, true);
});

test("jump attack waits for MovementEvent, queue progression and landing", () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin); view.advance(0);
  view.beginAttack(1, 1, {bossType: 1, type: 2, trayType: 5, targetless: true, hasTarget: true, gridAxis: 1});
  view.movementEvent(1, 1, "attack_in", 0);
  assert.equal(view.character(1).value.motion, "attack_in");
  view.movementEvent(1, 1, "attack_in", 1);
  assert.equal(view.movementEvent(1, 1, "attack_in", 1).ok, false);
  view.advance(100);
  near(view.character(1).value.current.y, 73.5);
  view.advance(200);
  assert.equal(view.character(1).value.motion, "await_attack");
  view.continueAttack(1, 1);
  assert.equal(view.character(1).value.motion, "attack");
  view.movementEvent(1, 1, "attack", 2);
  assert.equal(view.continueAttack(1, 1).ok, false);
  view.advance(450); view.continueAttack(1, 1);
  view.setHome(1, {x: 10, y: 20});
  assert.equal(view.movementEvent(1, 1, "attack_out", 2).value.completed, false);
  view.advance(650);
  assert.deepEqual(view.character(1).value.current, {x: 10, y: 20});
  assert.equal(view.character(1).value.motion, "landing");
  assert.equal(view.movementEvent(1, 1, "landing", 1).value.completed, true);
  assert.equal(view.movementEvent(1, 1, "landing", 1).ok, false);
  assert.equal(view.character(1).value.motion, "wait");
});

test("nonjump attack2 branch and stale generation remain separate", () => {
  const view = new QuestPresentation(); view.addCharacter(1, origin);
  view.beginAttack(1, 1, {bossType: 2, type: 1, trayType: 5, targetless: true});
  view.movementEvent(1, 1, "attack_in", 1);
  assert.equal(view.character(1).value.motion, "attack2");
  view.movementEvent(1, 1, "attack2", 1);
  assert.equal(view.movementEvent(1, 1, "attack_out", 1).value.completed, true);
  assert.equal(view.character(1).value.motion, "complete");
  view.beginRequest(1, 2);
  assert.equal(view.movementEvent(1, 1, "attack_out", 1).ok, false);
});

test("damage delay is independent, pauses hidden, and can defer display", () => {
  const timing = {type: 1, sideFlag: true, gx: 2, start: 0.1, span: 0.2, spanFlip: 0.3, flipped: false};
  near(hitDelay(timing).value, 0.5);
  near(hitDelay({...timing, flipped: true}).value, 0.1);
  near(hitDelay({...timing, type: 2, gy: 1, flipped: true}).value, 0.4);
  const view = new QuestPresentation(); view.addCharacter(1, origin); view.beginRequest(1, 1);
  view.advance(0); view.scheduleDamage(1, 1, timing);
  view.setForeground(false); view.advance(10000); view.setForeground(true); view.advance(20000);
  assert.equal(view.takeDamage(1, 1, true).value, false);
  view.advance(20500);
  assert.equal(view.takeDamage(1, 1, false).value, false);
  assert.equal(view.takeDamage(1, 1, true).value, true);
  assert.equal(view.takeDamage(1, 1, true).value, false);
});

test("speed scales presentation only and cancelled/cleared requests cannot restart", () => {
  const view = new QuestPresentation();
  view.addCharacter(1, origin); view.advance(0); view.changeSpeed(0, 2);
  view.beginRequest(1, 1); view.jump(1, 1, {x: 100, y: 0});
  view.advance(50);
  assert.deepEqual(view.character(1).value.current, {x: 50, y: 120});
  view.cancel(1, 1); view.advance(100);
  assert.deepEqual(view.character(1).value.current, {x: 50, y: 120});
  assert.equal(view.jump(1, 1, origin).ok, false);
  view.setForeground(false); view.clear(); view.addCharacter(1, origin);
  assert.equal(view.beginRequest(1, 1).ok, false);
  view.beginRequest(1, 2); view.jump(1, 2, {x: 100, y: 0});
  view.advance(200); view.advance(500);
  assert.deepEqual(view.character(1).value.current, origin);
});
