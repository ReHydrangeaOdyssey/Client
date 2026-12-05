import "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {ApiSession} from "../web/api/api-session.js";
import {PublicApi, httpsOrigin} from "../web/api/public-api.js";
import {ProtobufCodec} from "../web/api/protobuf-codec.js";
import {AuthorizationFlow} from "../web/api/api-authorization.js";
import {clientDataUrl,download,expectedDictionaryDigests,expectedManifest} from "../web/data/asset-source.js";
import {assetPolicy,readBoundedBody} from "../web/shared/io.js";

test("static body buffering cancels a stream when it exceeds its manifest size", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await readBoundedBody(new Response(stream), 1)).diagnostic, "size_mismatch");
  assert.equal(cancelled, true);
  assert.equal((await readBoundedBody(new Response(""), 0)).value.length, 0);
  assert.equal((await readBoundedBody(new Response("a"), 0)).ok, false);
});

test("WASM static manifest policy uses the original JSON text", () => {
  const hash = "a".repeat(64);
  const valid = JSON.stringify({version:hash, files:[{path:"app.js", size_bytes:1, sha256:hash}]});
  assert.deepEqual(assetPolicy("manifest", valid).value.files[0].parts, ["game", "app.js"]);
  assert.equal(assetPolicy("manifest", valid.replace('"path":', '"path":"other.js","path":')).ok, false);
});

test("managed data stays on Client origin while only expectations use a pinned Release", async t => {
  const oldFetch=globalThis.fetch,oldLocation=Object.getOwnPropertyDescriptor(globalThis,"location");
  t.after(()=>{globalThis.fetch=oldFetch;if(oldLocation)Object.defineProperty(globalThis,"location",oldLocation);else delete globalThis.location;});
  Object.defineProperty(globalThis,"location",{configurable:true,value:{origin:"https://client.invalid"}});
  const requests=[];
  const base="https://github.com/ReHydrangeaOdyssey/GameAssets/releases/download/fixture/";
  const manifest=base+"game_assets_manifest.json";
  const dictionary=base+"asset_dictionary_sha256.json";
  let downloadHost="https://objects.githubusercontent.com/fixture";
  globalThis.fetch=async (url,options)=>{
    requests.push([String(url),options]);
    const body=String(url).endsWith("/releases/42")
      ? JSON.stringify({id:42,tag_name:"fixture",assets:[
        {name:"game_assets_manifest.json",browser_download_url:manifest},
        {name:"asset_dictionary_sha256.json",browser_download_url:dictionary}
      ]}) : "{}";
    const final=[manifest,dictionary].includes(String(url)) ? downloadHost : String(url);
    const response=new Response(body);Object.defineProperty(response,"url",{value:final});return response;
  };
  assert.equal(clientDataUrl("./assets/data/items.csv").href,"https://client.invalid/assets/data/items.csv");
  assert.throws(()=>clientDataUrl("./assets/../secret"));
  assert.equal((await download("https://other.invalid/data",100)).ok,false);
  assert.equal(requests.length,0);
  assert.equal((await expectedManifest({schema_version:1,release_id:42,release_tag:"fixture"})).ok,true);
  assert.deepEqual(requests.map(r=>r[0]),[
    "https://api.github.com/repos/ReHydrangeaOdyssey/GameAssets/releases/42",
    manifest]);
  assert.equal(requests[1][1].credentials,"omit");
  assert.equal(requests[1][1].redirect,"follow");
  await download(clientDataUrl("./assets/quest/1.json"),100);
  assert.equal(requests[2][1].redirect,"error");
  assert.equal(requests[2][1].mode,"same-origin");
  assert.equal(requests[2][1].headers["X-ReORSG-Redownload"],"1");
  const source={schema_version:1,release_id:42,release_tag:"fixture"};
  assert.equal((await expectedDictionaryDigests(source)).ok,true);
  assert.equal(requests.at(-1)[0],dictionary);
  downloadHost="https://other.invalid/fixture";
  assert.equal((await expectedDictionaryDigests(source)).ok,false);
  globalThis.fetch=async()=>{const response=new Response("{}");Object.defineProperty(response,"url",{value:"https://other.invalid/data"});return response;};
  assert.equal((await download(clientDataUrl("./assets/quest/1.json"),100)).ok,false);
});

function api(status, contentType, chunks, maxResponseBytes = 16) {
  const session = new ApiSession();
  session.completeAuthentication(session.beginAuthentication(), {access_token:"synthetic",player_id:"1"});
  const codec = new ProtobufCodec(null);
  codec.encode = () => ({ok:true,value:new Uint8Array()});
  codec.decode = (_, bytes) => ({ok:true,value:[...bytes]});
  return new PublicApi({origin:"https://api.invalid",session,codec,timeoutMs:1000,maxResponseBytes,
    fetchRpc:async () => ({status,headers:new Headers({"Content-Type":contentType}),body:new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk)); controller.close(); },
    })})});
}

test("Rust API policies preserve normalized origins and owned identity", () => {
  assert.equal(httpsOrigin("https://API.invalid:443").value,"https://api.invalid");
  assert.equal(httpsOrigin("https://api.invalid/path").kind,"invalid_api_origin");
  const client=api(200,"application/x-protobuf",[]);
  assert.equal(client.prepare("GetArenaParty",{player_id:"2"}).kind,"identity_is_session_owned");
  assert.equal(client.prepare("Login",{}).kind,"authentication_origin_required");
});

test("Rust response buffering preserves limit and authentication errors", async () => {
  assert.deepEqual((await api(200,"application/x-protobuf",[[1],[2,3]]).call("GetArenaParty")).value,[1,2,3]);
  assert.equal((await api(200,"application/x-protobuf",[[1],[2,3]],2).call("GetArenaParty")).kind,"response_memory_budget_exceeded");
  const unauthorized=api(401,"text/html",[]);
  assert.equal((await unauthorized.call("GetArenaParty")).kind,"unauthenticated");
  assert.equal(unauthorized.session.connected,false);
});

test("Rust authorization validation consumes callback state before exchange", async () => {
  const session = new ApiSession();
  let saved = JSON.stringify({state:"state",verifier:"a".repeat(43),created_at:1000,
    client_origin:"https://client.invalid",public_api_origin:"https://api.invalid"});
  let cleaned = null;
  const flow = new AuthorizationFlow({session,origin:"https://api.invalid",async call(method, input) {
    assert.equal(saved, null);
    assert.equal(method,"ExchangeAuthorizationCode");
    assert.equal(input.authorization_code.length,32);
    return {ok:true,value:{access_token:"synthetic",player_id:"1"}};
  }}, {clientOrigin:"https://client.invalid",cryptoProvider:{},now:()=>1001,
    storage:{getItem:()=>saved,removeItem:()=>{saved=null;}},
    decodeAuthorizationCode:()=>new Uint8Array(32),replaceUrl:url=>{cleaned=url;}});
  assert.equal((await flow.consumeCallback("https://client.invalid/auth/callback/?code=code&state=state")).value,true);
  assert.equal(cleaned,"https://client.invalid/auth/callback/");
  assert.equal(flow.busy,false);
  assert.equal(session.connected,true);
});
