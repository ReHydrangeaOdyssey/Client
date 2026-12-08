import {opfsDirectory,writeFile} from "../shared/io.js";
import {ASSET_STORAGE_WRITE_LOCKS, allocateLocalId, deletionPolicy,offlineTransaction,withLocks} from "./offline-store.js";
import {requireSettledAssetOperations} from "./asset-operation-guard.js";
import {QUEST_CHECKPOINT_WRITE_PATH} from "../quest/quest-storage.js";
import {isManagedAssetPath, managedAssetPathKeys} from "./managed-asset-paths.js";
import {forgetAssetVerification} from "./asset-verification.js";
import {importPayloadPath} from "./asset-import-payloads.js";
import {markQueuedPayloadDiscarded, queuedDeletionRecord, queuedPayloadChoices} from "./asset-import-records.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "./asset-writer-state.js";
import {file, fingerprint, inspectDeletionFiles} from "./local-deletion-files.js";

const LOCKS=["reorsg-quest-run","offline-economy-write","reorsg-quest-party",...ASSET_STORAGE_WRITE_LOCKS];
const INVENTORY="settings/gacha/owned_characters.json";
function deletionFailure(category,path,error) {
  return {category,path,ok:false,error:error.message,code:error.supportCode,
    kind:error.name==="QuotaExceededError"?"storage_full":undefined};
}
function payloadId(path) {
  const id = Number(/^cache\/temp\/user_import\/([1-9][0-9]*)\/payload$/.exec(path)?.[1]);
  if (!Number.isSafeInteger(id)) throw new Error("破棄対象の配置待ち素材を確認できません。");
  return id;
}
async function snapshot() {
  return offlineTransaction((state,control)=>({answer:{state:state??null,control}}));
}
export class LocalDeletion {
  constructor(allowedPaths,invalidate=()=>{},balanceRows=()=>[]){this.allowedPaths=allowedPaths;this.invalidate=invalidate;this.balanceRows=balanceRows;}
  status(){return snapshot();}
  async #allowedUserPaths() {
    const protectedPaths = await managedAssetPathKeys();
    return (await this.allowedPaths()).filter(path => !isManagedAssetPath(protectedPaths, "./" + path));
  }
  options(){return offlineTransaction(state=>({answer:[
    ...deletionPolicy("options"), ...(state===undefined?[]:this.balanceRows(state))
      .filter(row=>row.item_id>4).map(row=>({id:"currency:"+row.item_id,label:row.name})),
  ]}));}
  #selection(selection,state){
    if(!selection.categories.some(category=>category.startsWith("currency:"))||state===undefined)return selection;
    return {...selection,masterItemIds:this.balanceRows(state).map(row=>row.item_id)};
  }
  async choices(){return withLocks(LOCKS,async()=>{
    const allowed=await this.#allowedUserPaths();
    const userPaths=[];
    await inspectDeletionFiles(allowed,path=>userPaths.push(path));
    return userPaths;
  });}
  queueChoices() {
    return withLocks(LOCKS, async () => (await queuedPayloadChoices()).map(item => ({
      path:importPayloadPath(item.import_id).slice(2), name:item.source_relative_path, size:item.size_bytes,
    })));
  }
  async #inspectSelection(selection) {
    if (selection.categories.includes("checkpoint") && await file(QUEST_CHECKPOINT_WRITE_PATH))
      throw Object.assign(new Error("Questの再開データに未完了の保存処理があります。"),
        {supportCode:"QUEST_CHECKPOINT_RECOVERY_REQUIRED"});
    const allowed = selection.categories.includes("assets") ? await this.#allowedUserPaths() : [];
    if (selection.categories.includes("queued_imports")) {
      for (const item of await queuedPayloadChoices()) {
        const path = importPayloadPath(item.import_id).slice(2);
        if (selection.assetPaths.includes(path)) allowed.push(path);
      }
    }
    const files = await inspectDeletionFiles(allowed);
    for (const path of allowed.filter(path => path.startsWith("cache/"))) {
      const recorded = files.find(entry => entry.path === path);
      if (!recorded) throw new Error("配置待ちの素材が見つかりません。");
      await queuedDeletionRecord(payloadId(path), recorded);
    }
    return {allowed, files};
  }
  async preview(selection){return withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations();
    const {allowed, files} = await this.#inspectSelection(selection);
    const {state,control}=await snapshot();
    return deletionPolicy("prepare",state,control,this.#selection(selection,state),files,allowed);
  });}
  async execute(confirmed){const result=await withLocks(LOCKS,async()=>{
    await requireSettledAssetOperations();
    const {allowed, files} = await this.#inspectSelection(confirmed.selection);
    await offlineTransaction((state,control)=>{
      const current=deletionPolicy("prepare",state??null,control,this.#selection(confirmed.selection,state),files,allowed);
      const committed=deletionPolicy("commit",state??null,control,confirmed,current);
      const result={control:committed.control,answer:null};
      if(state!==undefined)result.state=committed.state;
      return result;
    },true);
    return this.#resume();
  });await this.invalidate(confirmed.categories);return result;}
  async resume(){const result=await withLocks(LOCKS,()=>this.#resume());if(result.categories)await this.invalidate(result.categories);return result;}
  async #mark(path){await offlineTransaction((_state,control)=>({control:deletionPolicy("progress",control,path),answer:null}),true);}
  async #resume(){
    const {state,control}=await snapshot();
    if(!control.pending)return {complete:true,results:[]};
    const allowed=control.pending.categories?.includes("assets")?await this.#allowedUserPaths():[];
    const queued = new Map();
    if (control.pending.categories?.includes("queued_imports")) {
      await verifyAssetWriterStopped();
      for (const item of control.pending.files.filter(item => item.category === "queued_imports")) {
        const record = await queuedDeletionRecord(payloadId(item.path), item);
        queued.set(item.path, record);
        allowed.push(item.path);
      }
    }
    const journal=deletionPolicy("resume",control,allowed);
    const results=[];
    for(const category of journal.categories)
      if(category.startsWith("currency:")||["history","episode"].includes(category))results.push({category,path:"IndexedDB",ok:true});
    if(journal.inventory_synced&&journal.categories.includes("ownership"))results.push({category:"ownership",path:INVENTORY,ok:true});
    if(!journal.inventory_synced){
      try{
        if(!Array.isArray(state?.owned_characters)||state.owned_characters.length!==1000||state.owned_characters.some(item=>item!==null))throw new Error("削除後の所持正本が不正です。");
        const expected=JSON.stringify(state.owned_characters);
        await writeFile(await opfsDirectory(["settings","gacha"],true),"owned_characters.json",expected);
        if(await(await file(INVENTORY)).text()!==expected)throw new Error("所持コピーの読戻しが一致しません。");
        await this.#mark(INVENTORY);results.push({category:"ownership",path:INVENTORY,ok:true});
      }catch(error){results.push(deletionFailure("ownership",INVENTORY,error));}
    }
    const completed = new Set(journal.completed);
    for(const item of journal.files){
      if(completed.has(item.path)){results.push({category:item.category,path:item.path,ok:true});continue;}
      try{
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
        if(item.category==="assets")await forgetAssetVerification(["./"+item.path]);
        if(item.category==="queued_imports")await markQueuedPayloadDiscarded(queued.get(item.path));
        await this.#mark(item.path);results.push({category:item.category,path:item.path,ok:true});
      }catch(error){results.push(deletionFailure(item.category,item.path,error));}
    }
    if(results.some(r=>!r.ok))return {complete:false,results,categories:journal.categories};
    await offlineTransaction((_state,current)=>({control:deletionPolicy("finish",current),answer:null}),true);
    return {complete:true,results,categories:journal.categories};
  }
}
