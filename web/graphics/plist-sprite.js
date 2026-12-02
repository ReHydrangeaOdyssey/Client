import {parsePlist,base64} from "./plist.js";
import {localPath} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
async function embeddedImage(value) {
  let bytes=typeof value==="string"?base64(value):value instanceof Uint8Array?value:Uint8Array.from(value??[]);
  if(bytes[0]===31&&bytes[1]===139){if(!globalThis.DecompressionStream)throw new Error("gzip decoding unavailable");bytes=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());}
  return createImageBitmap(new Blob([bytes]),{premultiplyAlpha:"none",imageOrientation:"none"});
}
async function atlasImage(plist,source,assets) {
  let embedded;
  for(const container of [plist.metadata,plist])for(const key of ["textureImageData","textureData","imageData"])
    if(embedded===undefined&&container?.[key]!==undefined)embedded=container[key];
  if(source.texture==="embedded"||source.texture===undefined&&embedded!==undefined) {if(embedded===undefined)throw new Error("Embedded atlas image missing");return embeddedImage(embedded);}
  if(embedded!==undefined)throw new Error("Atlas storage disagrees with explicit external source");
  const directory=source.plist.slice(0,source.plist.lastIndexOf('/')+1),stem=source.plist.split("/").at(-1).replace(/\.plist$/,"");
  const names=[source.image,plist.metadata?.realTextureFileName,plist.metadata?.textureFileName,...["png","jpg"].map(ext=>stem+"."+ext)].filter(v=>v!==undefined);
  for(const name of names){
    if(typeof name!=="string"||!localPath(name))throw new Error("Unsafe external atlas reference");
    const file=directory+name,extension=name.split(".").at(-1);
    if(!["png","jpg"].includes(extension))throw new Error("Unsupported external atlas image format");
    if(assets.paths&&!(await assets.paths(extension,true)).has(file.slice(9)))continue;
    return assets.image({file});
  }
  throw new Error("External atlas reference is unresolved");
}
async function restore(image,g) {
  const {x,y,sw,sh,tw,th,width,height,ox,oy,rotated}=g;
  const canvas=new OffscreenCanvas(width,height),context=canvas.getContext("2d");
  if(!context)throw new Error("Atlas canvas unavailable");
  if(rotated){context.translate(ox,oy+th);context.rotate(-Math.PI/2);context.drawImage(image,x,y,sw,sh,0,0,sw,sh);}
  else context.drawImage(image,x,y,sw,sh,ox,oy,tw,th);
  return createImageBitmap(canvas,{premultiplyAlpha:"none"});
}
export async function loadPlistAtlas(source,assets) {
  const loaded=await assets.bytes(source.plist),plist=parsePlist(loaded.bytes);
  if(!plist.frames)throw new Error("Plist is not a sprite atlas");
  const parsed=JSON.parse(rustCore().animation("atlasFrames",JSON.stringify([plist.frames])));
  if(!parsed.ok)throw new Error(parsed.error);
  const frames=new Map(parsed.value);
  const image=await atlasImage(plist,source,assets);
  try{
    for(const g of frames.values())if(g.x+g.sw>image.width||g.y+g.sh>image.height)throw new Error("Atlas crop exceeds image");
    return {frames,async sprite(name){const g=frames.get(name);if(!g)throw new Error("Unknown atlas sprite");return restore(image,g);},dispose(){image.close();}};
  }catch(error){image.close();throw error;}
}
export async function decodePlistSprite(source,assets) {
  if(source.type!=="plist_sprite"||typeof source.sprite!=="string"||!["embedded","external"].includes(source.texture))throw new Error("Invalid plist source");
  const atlas=await loadPlistAtlas(source,assets);
  try{return await atlas.sprite(source.sprite);}finally{atlas.dispose();}
}
