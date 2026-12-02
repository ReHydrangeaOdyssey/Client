import core from "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {AudioSystem} from "../web/audio/audio-system.js";

test("Rust PCM and clock preserve channel order and recover from underruns", () => {
  const pcm = new core.StereoPcm(new Float32Array([1,2,3,4]),22050);
  const clock = new core.AudioClock(1);
  try {
    assert.deepEqual([...pcm.channel(0)],[1,3]);
    assert.deepEqual([...pcm.channel(1)],[2,4]);
    assert.equal(clock.schedule(1,11025,22050),1);
    assert.equal(clock.refill(1.25),false);
    assert.equal(clock.schedule(2,11025,22050),2);
    assert.equal(clock.started(),1);
  } finally {pcm.free();clock.free();}
});

test("failed Web Audio setup releases Rust playback slots", async () => {
  const audio = new AudioSystem();
  let attempts = 0;
  audio.context = {state:"running",createGain(){attempts++;throw new Error("synthetic gain failure");},close(){}};
  try {
    for(let i=0;i<7;i++) await assert.rejects(audio.play({hash:"effect"},"se"),/synthetic gain failure/);
    assert.equal(attempts,7);
  } finally {audio.destroy();audio.destroy();}
});
