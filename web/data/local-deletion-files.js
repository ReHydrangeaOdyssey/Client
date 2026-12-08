import {digest, opfsDirectory} from "../shared/io.js";
import {assetHash} from "./asset-blob.js";
import {deletionPolicy} from "./offline-store.js";

export async function file(path) {
  const parts=path.split('/');
  try{return await(await(await opfsDirectory(parts.slice(0,-1))).getFileHandle(parts.at(-1))).getFile();}
  catch(error){if(error.name==="NotFoundError")return null;throw error;}
}
export async function fingerprint(path,blob) {
  const hash = path.startsWith("cache/temp/user_import/") ? await assetHash(blob) : await digest(await blob.arrayBuffer());
  return {path,size:blob.size,sha256:hash};
}

export async function inspectDeletionFiles(allowed, onUserPath) {
  const files=[];
  async function visit(directory,prefix="") {
    for await(const [name,handle] of directory.entries()){
      const path=prefix+name;
      if(handle.kind==="directory") {
        // Only these user-data roots can contain deletable files; protected roots are never opened.
        if(!prefix&&!["assets","cache","settings",".cache"].includes(name))continue;
        if(["assets/data","assets/dict","assets/scene","assets/gacha","assets/quest","assets/fallback_assets","cache/game_assets","settings/gacha"].includes(path))continue;
        await visit(handle,path+'/');
      }else{
        const category=deletionPolicy("category",path,allowed);
        if(category===null)continue;
        if(category==="assets")onUserPath?.(path);
        files.push(await fingerprint(path,await handle.getFile()));
      }
    }
  }
  await visit(await opfsDirectory([]));
  return files;
}
