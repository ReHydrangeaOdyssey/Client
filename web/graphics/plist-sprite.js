import {parsePlistAtlas,base64} from "./plist.js";
import {rustCore} from "../shared/rust-core.js";
import {decodeAssetBytes} from "../shared/io.js";
function plan(method,...args) {
  const result=JSON.parse(rustCore().image_source(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function embeddedImage(value) {
  let bytes=typeof value==="string"?base64(value):value instanceof Uint8Array?value:Uint8Array.from(value??[]);
  if(bytes[0]===31&&bytes[1]===139){if(!globalThis.DecompressionStream)throw new Error("gzip decoding unavailable");bytes=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());}
  return createImageBitmap(new Blob([bytes]),{premultiplyAlpha:"none",imageOrientation:"none"});
}
async function atlasSource(selected, assets) {
  if (Object.hasOwn(selected, "embedded")) return selected;
  const candidates=[];
  for (const candidate of selected.candidates) {
    if (!candidate.ok) throw new Error(candidate.error);
    const {file, extension} = candidate.value;
    if (assets.canonicalAssetPath) {
      const path = await assets.canonicalAssetPath(file.slice(9), extension, true);
      if (path) candidates.push("./assets/" + path);
    } else if (!assets.paths || (await assets.paths(extension, true)).has(file.slice(9))) {
      candidates.push(file);
    }
  }
  return {file:plan("select_external",candidates)};
}
async function restore(image,g) {
  const {x,y,sw,sh,tw,th,width,height,ox,oy,rotated}=g;
  const canvas=new OffscreenCanvas(width,height),context=canvas.getContext("2d");
  if(!context)throw new Error("Atlas canvas unavailable");
  if(rotated){context.translate(ox,oy+th);context.rotate(-Math.PI/2);context.drawImage(image,x,y,sw,sh,0,0,sw,sh);}
  else context.drawImage(image,x,y,sw,sh,ox,oy,tw,th);
  return createImageBitmap(canvas,{premultiplyAlpha:"none"});
}
async function readAtlas(source, assets, {bytes}, options) {
  const parsed = parsePlistAtlas(bytes, source, options);
  return {frames:new Map(parsed.frames), structureBytes:bytes, texture:await atlasSource(parsed.texture, assets)};
}
export async function inspectPlistAtlas(source, assets, signal) {
  const atlas = await readAtlas(source, assets, await assets.bytes(source.plist, {signal}));
  signal?.throwIfAborted();
  const {texture} = atlas;
  if (texture.file) {
    try {
      await assets.file(texture.file, {signal});
    } catch (error) {
      throw Object.assign(error, {assetPath:texture.file});
    }
  }
  return atlas;
}
export async function confirmPlistSpriteFiles(source, assets, signal) {
  plan("source", source);
  const {frames} = await inspectPlistAtlas(source, assets, signal);
  if (!frames.has(source.sprite)) throw new Error("Unknown atlas sprite");
}
export async function loadPlistAtlas(source,assets,signal) {
  return decodeAssetBytes(assets, source.plist, "sprite_atlas", signal,
    loaded => prepareAtlas(source, assets, signal, loaded), atlas => atlas.dispose());
}

async function prepareAtlas(source, assets, signal, loaded) {
  const {frames, structureBytes, texture} = await readAtlas(source, assets, loaded, {typedImage:true});
  signal?.throwIfAborted();
  const image = texture.file ? await assets.image(texture, {signal}) : await embeddedImage(texture.embedded);
  try{
    signal?.throwIfAborted();
    plan("bounds",[...frames.values()],image.width,image.height);
    return {frames,structureBytes,async sprite(name){const g=frames.get(name);if(!g)throw new Error("Unknown atlas sprite");return restore(image,g);},dispose(){image.close();}};
  }catch(error){image.close();throw error;}
}
export async function decodePlistSprite(source,assets,signal) {
  plan("source",source);
  const atlas=await loadPlistAtlas(source,assets,signal);
  try {
    signal?.throwIfAborted();
    return await atlas.sprite(source.sprite);
  } finally { atlas.dispose(); }
}
