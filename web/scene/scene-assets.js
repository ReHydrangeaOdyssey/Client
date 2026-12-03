import {decodeAnimation} from "../graphics/animation-assets.js";
import {decodePlistSprite} from "../graphics/plist-sprite.js";
import {digest, assetPolicy, opfsDirectory} from "../shared/io.js";

import {rustCore} from "../shared/rust-core.js";
const EXTENSIONS=["png","jpg","hca","usm","plist","ExportJson"];
function safeAsset(path) { return typeof path === "string" && rustCore().safe_scene_asset(path); }
export function dictionaryPaths(data, extension) {
  const result = assetPolicy("dictionary", data, extension);
  if (!result.ok) throw new Error(result.error);
  return new Set(result.value);
}
export class SceneAssets {
  constructor({spriteDecoder,animationDecoder,audioDecoder}={}) {
    this.spriteDecoder=spriteDecoder??decodePlistSprite;this.animationDecoder=animationDecoder??decodeAnimation;this.audioDecoder=audioDecoder;
    this.dictionaries=new Map();
  }
  async readFile(parts) {
    const directory=await opfsDirectory(parts.slice(0,-1));
    return (await directory.getFileHandle(parts.at(-1))).getFile();
  }
  async paths(extension,optional=false) {
    if(!this.dictionaries.has(extension)) {
      let dictionary;
      try {dictionary=await this.readFile(["assets","dict",extension.toLowerCase(),"assets_dict.json"]);}
      catch(error){if(optional&&error.name==="NotFoundError")return new Set();throw new Error("AssetDictionary unavailable: "+extension+" ("+error.name+")");}
      this.dictionaries.set(extension,dictionaryPaths(JSON.parse(await dictionary.text()),extension));
    }
    return this.dictionaries.get(extension);
  }
  async file(file) {
    if(typeof file!=="string"||!file.startsWith("./assets/")||!safeAsset(file.slice(9)))throw new Error("Unsafe Scene asset path");
    const path=file.slice(9), extension=path.split('.').at(-1);
    if(!EXTENSIONS.includes(extension))throw new Error("Unsupported asset extension: "+extension);
    await this.paths(extension);
    if(!this.dictionaries.get(extension).has(path))throw new Error("Asset path is not allowed by dictionary: "+file);
    const blob=await this.readFile(["assets",...path.split('/')]);
    if(!blob.size)throw new Error("Empty asset: "+file);
    return blob;
  }
  async bytes(file) {
    const blob=await this.file(file),bytes=await blob.arrayBuffer();
    return {bytes,hash:await digest(bytes),extension:file.split('.').at(-1)};
  }
  async image(data) {
    if(data.source) {
      if(data.file!==undefined||data.uv!==undefined)throw new Error("Mixed file and plist source");
      if(!this.spriteDecoder)throw new Error("unsupported_format: plist sprite decoder is not connected");
      return this.spriteDecoder(data.source,this);
    }
    const {bytes,extension}=await this.bytes(data.file),signature=new Uint8Array(bytes);
    let mime;
    try{mime=rustCore().image_mime(extension,signature);}catch(error){throw new Error(String(error)+": "+data.file);}
    return createImageBitmap(new Blob([bytes],{type:mime}),{premultiplyAlpha:"none",imageOrientation:"none"});
  }
  async animation(data) {
    if(!this.animationDecoder)throw new Error("unsupported_format: ExportJson decoder is not connected");
    return this.animationDecoder(data,this);
  }
  async audio(data) {
    if(!this.audioDecoder)throw new Error("unsupported_format: HCA decoder is not connected");
    return this.audioDecoder(data,this);
  }
  async voice(reference) {
    const dictionary=JSON.parse(await(await this.readFile(["assets","dict","hca","assets_dict.json"])).text());
    const resolved=assetPolicy("voiceReference",reference,dictionary);
    if(!resolved.ok)throw new Error(resolved.error);
    let failure;
    for(const file of resolved.value){
      try{return await this.audio({file});}catch(error){failure=error;}
    }
    throw failure??new Error("Voice resource unavailable");
  }
  async deletionPaths() {
    const paths=[];
    for(const extension of EXTENSIONS)for(const path of await this.paths(extension,true))paths.push("assets/"+path);
    for(const name of ["CUT","STICK","HIT","SHOOT"])paths.push(`assets/memorial/json/collection/${name}.json`);
    return paths;
  }
}
