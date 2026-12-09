import {digest, opfsDirectory, readOpfsFileIfPresent, writeFile} from "../shared/io.js";
import {assetHash} from "./asset-blob.js";
import {trackDestinationWrites} from "./asset-writer-state.js";
import {allocateLocalId, deletionPolicy} from "./offline-store.js";

export const INVENTORY = "settings/gacha/owned_characters.json";

export async function file(path) {
  return readOpfsFileIfPresent(path.split("/"));
}
async function fingerprint(path,blob) {
  const hash = path.startsWith("cache/temp/user_import/") ? await assetHash(blob) : await digest(await blob.arrayBuffer());
  return {path,size:blob.size,sha256:hash};
}

export async function inspectDeletionPath(path) {
  const blob = await file(path);
  return blob ? [await fingerprint(path, blob)] : [];
}

export async function inspectDeletionFiles(allowed, onUserPath) {
  const files=[];
  async function visit(directory,prefix="") {
    for await(const [name,handle] of directory.entries()){
      const path=prefix+name;
      if(handle.kind==="directory") {
        // Only these user-data roots can contain deletable files; protected roots are never opened.
        if(!prefix&&!["assets","cache","settings",".cache"].includes(name))continue;
        if(["assets/data","assets/dict","assets/scene","assets/gacha","assets/quest","assets/fallback_assets",
          "assets/.versions","cache/game_assets","settings/gacha"].includes(path))continue;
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

export async function removeConfirmedFile(item) {
  const current=await file(item.path);
  if(current){
    const checked=await fingerprint(item.path,current);
    if(checked.sha256!==item.sha256||checked.size!==item.size)
      throw Object.assign(new Error("The confirmed file fingerprint changed"),{supportCode:"LOCAL_DELETION_FILE_CHANGED"});
    const parts=item.path.split('/');
    const remove = async () => (await opfsDirectory(parts.slice(0,-1))).removeEntry(parts.at(-1));
    if (item.category === "queued_imports")
      await trackDestinationWrites(await allocateLocalId("operation_id"), ["./" + item.path], remove);
    else await remove();
  }
  if(await file(item.path))throw new Error("削除後もファイルが存在します。");
}

export async function syncClearedInventory(state) {
  if(!Array.isArray(state?.owned_characters)||state.owned_characters.length!==1000||state.owned_characters.some(item=>item!==null))throw new Error("削除後の所持正本が不正です。");
  const expected=JSON.stringify(state.owned_characters);
  await writeFile(await opfsDirectory(["settings","gacha"],true),"owned_characters.json",expected);
  if(await(await file(INVENTORY)).text()!==expected)throw new Error("所持コピーの読戻しが一致しません。");
}
