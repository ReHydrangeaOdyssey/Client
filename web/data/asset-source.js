import {assetPolicy,fail,ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

export const CHARACTER_FALLBACK = "./assets/fallback_assets/character.png";

const releasePath = "/ReHydrangeaOdyssey/GameAssets/releases/download/";
const githubRelease = url => url.origin === "https://github.com" &&
  url.pathname.startsWith(releasePath) && url.pathname.length > releasePath.length;

export async function download(url,limit,{expectation=false,binary=false,signal,onBytes}={}) {
  if(!expectation&&new URL(url,location.origin).origin!==location.origin)
    return fail("Clientと異なるOriginのデータ取得を拒否しました。");
  if (binary && expectation && !githubRelease(new URL(url)))
    return fail("GameAssets Release の配布 URL が不正です。");
  const response=await fetch(url,{credentials:"omit",redirect:binary?"follow":"error",cache:"no-store",
    mode:expectation?"cors":"same-origin",signal,
    headers:expectation?{Accept:binary?"application/octet-stream":"application/vnd.github+json"}:{"X-ReORSG-Redownload":"1"}});
  if(!response.ok||!response.body)return {...fail("データを取得できません: "+url),kind:response.status===404?"missing":"network"};
  const final=new URL(response.url);
  const permitted = !expectation ? final.origin === location.origin :
    binary ? githubRelease(final) ||
      ["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(final.origin) :
      final.origin === "https://api.github.com";
  if(!permitted){await response.body.cancel();return fail("配布元以外の応答を拒否しました。");}
  const reader=response.body.getReader(),buffer=new (rustCore().ApiResponseBody)(limit);
  let received=0;
  try {
    while(true){const {done,value}=await reader.read();if(done)break;
      if(!buffer.append(value)){await reader.cancel();return fail("配布データの受信量が上限を超えました。");}
      received+=value.length;onBytes?.(received);}
    return ok(buffer.take());
  } finally {reader.releaseLock();buffer.free();}
}
async function expectedReleaseAsset(source, policy, signal) {
  const planned=assetPolicy("source",source);if(!planned.ok)return planned;
  const limit=assetPolicy("jsonByteLimit");if(!limit.ok)return limit;
  const metadata=await download(planned.value,limit.value,{expectation:true,signal});if(!metadata.ok)return metadata;
  const text=new TextDecoder("utf-8",{fatal:true}).decode(metadata.value);
  const asset=assetPolicy(policy,source,text);if(!asset.ok)return asset;
  return download(asset.value,limit.value,{expectation:true,binary:true,signal});
}
export const expectedManifest = (source, signal) => expectedReleaseAsset(source, "releaseManifest", signal);
export const expectedDictionaryDigests = (source, signal) => expectedReleaseAsset(source, "releaseDictionaryDigests", signal);
export function clientDataUrl(path) {
  if(typeof path!=="string"||!path.startsWith("./assets/")||!rustCore().local_asset_path(path.slice(2)))
    throw new Error("Invalid Client data path");
  return new URL(path.slice(1),location.origin);
}
