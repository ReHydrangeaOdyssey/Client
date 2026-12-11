import {base64} from "./plist.js";

export async function embeddedImage(value) {
  let bytes=typeof value==="string"?base64(value):value instanceof Uint8Array?value:Uint8Array.from(value??[]);
  if(bytes[0]===31&&bytes[1]===139){if(!globalThis.DecompressionStream)throw new Error("gzip decoding unavailable");bytes=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());}
  return createImageBitmap(new Blob([bytes]),{premultiplyAlpha:"none",imageOrientation:"none"});
}

export async function restoreSprite(image,g) {
  const {x,y,sw,sh,tw,th,width,height,ox,oy,rotated}=g;
  const canvas=new OffscreenCanvas(width,height),context=canvas.getContext("2d");
  if(!context)throw new Error("Atlas canvas unavailable");
  if(rotated){context.translate(ox,oy+th);context.rotate(-Math.PI/2);context.drawImage(image,x,y,sw,sh,0,0,sw,sh);}
  else context.drawImage(image,x,y,sw,sh,ox,oy,tw,th);
  return createImageBitmap(canvas,{premultiplyAlpha:"none"});
}
