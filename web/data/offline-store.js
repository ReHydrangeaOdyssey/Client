import {rustCore} from "../shared/rust-core.js";
import {boundary,fail} from "../shared/io.js";

export function deletionPolicy(method,...args) {
  const result=JSON.parse(rustCore().local_deletion(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
function openDatabase() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open("reorsg-offline",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("quest");
    request.onerror=()=>reject(request.error);
    request.onblocked=()=>reject(new Error("別の画面で保存状態を変更しています。"));
    request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>db.close();resolve(db);};
  });
}
// The callback is synchronous: state, deletion generation and journal share one IDB transaction.
export async function offlineTransaction(change,write=false) {
  const db=await openDatabase();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("quest",write?"readwrite":"readonly"),store=tx.objectStore("quest");
    const stateRequest=store.get("state"),controlRequest=store.get("deletion-control");
    let count=0,answer,error;
    const ready=()=>{
      if(++count!==2)return;
      try{
        if(controlRequest.result===null)throw new Error("削除管理情報が破損しています。");
        if(stateRequest.result===null)throw new Error("経済正本が破損しています。");
        const control=controlRequest.result===undefined?deletionPolicy("initial"):controlRequest.result;
        const result=change(stateRequest.result,control);
        answer=result.answer;
        if(write){
          if(Object.hasOwn(result,"state"))store.put(result.state,"state");
          if(Object.hasOwn(result,"control"))store.put(result.control,"deletion-control");
        }
      }catch(failure){error=failure;tx.abort();}
    };
    stateRequest.onsuccess=ready;controlRequest.onsuccess=ready;
    tx.oncomplete=()=>{db.close();resolve(answer);};
    tx.onabort=()=>{db.close();reject(error??tx.error??new Error("保存が中断されました。"));};
    tx.onerror=()=>{error??=tx.error;};
  });
}
export async function generation() {
  return offlineTransaction((_state,control)=>({answer:deletionPolicy("guard",control,null)}));
}
export async function withLocks(names,work) {
  if(!navigator.locks)throw new Error("排他保存に対応したブラウザーが必要です。");
  const next=index=>index===names.length?work():navigator.locks.request(names[index],{mode:"exclusive",ifAvailable:true},lock=>{
    if(!lock)throw new Error("他の操作が実行中です。完了後に再試行してください。");
    return next(index+1);
  });
  return next(0);
}
export async function guardedWrite(expected,work,names=["reorsg-data-write"]) {
  const result=await boundary(()=>withLocks(names,async()=>{
    await offlineTransaction((_state,control)=>({answer:deletionPolicy("guard",control,expected)}));
    return work();
  }));
  return result.ok?result.value:fail(result.error);
}
