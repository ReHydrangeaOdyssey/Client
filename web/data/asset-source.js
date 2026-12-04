import {assetPolicy,fail,ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

export async function download(url,limit,{expectation=false,binary=false}={}) {
  if(!expectation&&new URL(url,location.origin).origin!==location.origin)
    return fail("Clientと異なるOriginのデータ取得を拒否しました。");
  const response=await fetch(url,{credentials:"omit",redirect:binary?"follow":"error",cache:"no-store",
    mode:expectation?"cors":"same-origin",
    headers:expectation?{Accept:binary?"application/octet-stream":"application/vnd.github+json"}:{"X-ReORSG-Redownload":"1"}});
  if(!response.ok||!response.body)return {...fail("データを取得できません: "+url),kind:response.status===404?"missing":"network"};
  const final=new URL(response.url);
  const permitted=expectation
    ? final.protocol==="https:"&&["api.github.com","release-assets.githubusercontent.com"].includes(final.hostname)
    : final.origin===location.origin;
  if(!permitted){await response.body.cancel();return fail("配布元以外の応答を拒否しました。");}
  const reader=response.body.getReader(),buffer=new (rustCore().ApiResponseBody)(limit);
  try {
    while(true){const {done,value}=await reader.read();if(done)break;
      if(!buffer.append(value)){await reader.cancel();return fail("配布データの受信量が上限を超えました。");}}
    return ok(buffer.take());
  } finally {reader.releaseLock();buffer.free();}
}
export async function expectedManifest(source) {
  const planned=assetPolicy("source",source);if(!planned.ok)return planned;
  const limit=assetPolicy("jsonByteLimit");if(!limit.ok)return limit;
  const metadata=await download(planned.value,limit.value,{expectation:true});if(!metadata.ok)return metadata;
  const text=new TextDecoder("utf-8",{fatal:true}).decode(metadata.value);
  const asset=assetPolicy("releaseManifest",source,text);if(!asset.ok)return asset;
  return download(asset.value,limit.value,{expectation:true,binary:true});
}
export function clientDataUrl(path) {
  if(typeof path!=="string"||!path.startsWith("./assets/")||!rustCore().local_asset_path(path.slice(2)))
    throw new Error("Invalid Client data path");
  return new URL(path.slice(1),location.origin);
}
