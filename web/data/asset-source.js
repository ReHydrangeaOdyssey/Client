import {assetPolicy,fail,ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

export const CHARACTER_FALLBACK = "./assets/fallback_assets/character.png";

export async function download(url,limit,{signal,onBytes}={}) {
  if (new URL(url,location.origin).origin !== location.origin)
    return fail("Client????????????");
  const response=await fetch(url,{credentials:"omit",redirect:"error",cache:"no-store",
    mode:"same-origin",signal,headers:{"X-ReORSG-Redownload":"1"}});
  if (!response.ok || !response.body)
    return {...fail("?????????????????"),kind:response.status===404?"missing":"network"};
  if (new URL(response.url).origin !== location.origin) {
    await response.body.cancel();
    return fail("Client????????????");
  }
  const reader=response.body.getReader(),buffer=new (rustCore().ApiResponseBody)(limit);
  let received=0;
  try {
    while(true){const {done,value}=await reader.read();if(done)break;
      if(!buffer.append(value)){await reader.cancel();return fail("配布データの受信量が上限を超えました。");}
      received+=value.length;onBytes?.(received);}
    return ok(buffer.take());
  } finally {reader.releaseLock();buffer.free();}
}
export function expectedManifest(source, signal) {
  const valid = assetPolicy("source", source);
  if (!valid.ok) return valid;
  const limit = assetPolicy("jsonByteLimit");
  return limit.ok ? download(new URL("/game_assets_manifest.json", location.origin), limit.value, {signal}) : limit;
}
export function clientDataUrl(path) {
  if(typeof path!=="string"||!path.startsWith("./assets/")||!rustCore().local_asset_path(path.slice(2)))
    throw new Error("Invalid Client data path");
  return new URL(path.slice(1),location.origin);
}
