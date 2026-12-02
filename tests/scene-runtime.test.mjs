import core from "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {webcrypto, createHash} from "node:crypto";
import {SceneRuntime} from "../web/scene/scene-runtime.js";
import {resolveBindings} from "../web/scene/scene-bindings.js";

test("Rust Scene state releases failed transitions and validates binding identity", async () => {
  const previous = globalThis.crypto;
  globalThis.crypto = webcrypto;
  try {
    const id = Number.parseInt(createHash("sha256").update("title").digest("hex").slice(0,12),16);
    const loading = [];
    let ready;
    const runtime = new SceneRuntime(core,{setLoading:value=>loading.push(value),checkEntry:()=>new Promise(resolve=>{ready=resolve;})});
    assert.equal((await runtime.setIndex({scenes:[{scene_name:"title",scene_id:id}]})).ok,true);
    const pending = runtime.transition("title","version",0);
    assert.equal(runtime.loading,true);
    assert.equal((await runtime.transition("title","version",0)).ok,false);
    ready({ok:false,error:"synthetic entry failure"});
    assert.equal((await pending).error,"synthetic entry failure");
    assert.equal(runtime.loading,false);
    assert.deepEqual(loading,[true,false]);
    const scene={scene:"title",assets:{ui:{button:{start:{}},"toggle button":{}}}};
    const execute=()=>({ok:true,value:null});
    assert.equal(runtime.registerBinding(scene,"ui.button.start",execute).ok,true);
    const bindings=resolveBindings({[id]:{start:{action:"start"}}},new Map([["title",scene]]),new Map([["title",id]]),new Map([["start",{kind:"button",execute}]]));
    assert.equal(bindings.ok,true);
    assert.equal(bindings.value.get(id+"/ui.button.start"),execute);
    assert.equal(runtime.registerCondition("condition1",execute).ok,false);
  } finally { globalThis.crypto=previous; }
});
