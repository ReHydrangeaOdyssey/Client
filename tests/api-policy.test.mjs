import "./wasm-core.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {ApiSession} from "../web/api/api-session.js";
import {PublicApi, httpsOrigin} from "../web/api/public-api.js";
import {ProtobufCodec} from "../web/api/protobuf-codec.js";
import {AuthorizationFlow} from "../web/api/api-authorization.js";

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
