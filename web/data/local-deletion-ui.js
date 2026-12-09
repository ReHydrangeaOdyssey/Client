import {boundary} from "../shared/io.js";
import {storageError, userError} from "../shared/user-error.js";
import {deletionPolicy} from "./offline-store.js";

function element(tag,text) {const node=document.createElement(tag);if(text!==undefined)node.textContent=text;return node;}
export class LocalDeletionUI {
  constructor(service,{onComplete=()=>{},onOpen=()=>{}}={}) {
    this.service=service;this.onComplete=onComplete;this.onOpen=onOpen;this.busy=false;this.changed=false;
    this.labels=new Map(deletionPolicy("options").map(option=>[option.id,option.label]));
    this.button=element("button","データ削除");this.button.hidden=true;
    document.querySelector("#settings-local-data").append(this.button);
    this.dialog=element("dialog");this.dialog.setAttribute("aria-label","ローカルデータ削除");document.body.append(this.dialog);
    this.button.onclick=()=>this.open();
    this.dialog.addEventListener("cancel",event=>{if(this.busy)event.preventDefault();});
    this.dialog.addEventListener("close",()=>{if(this.changed)this.onComplete();});
  }
  setScene(name){this.button.hidden=name!=="title";if(name!=="title"&&this.dialog.open)this.dialog.close();}
  action(label,handler) {const button=element("button",label);button.type="button";button.onclick=()=>this.run(handler);this.dialog.append(button);return button;}
  async run(handler) {
    if(this.busy)return;this.busy=true;
    this.dialog.querySelectorAll("button,input").forEach(node=>node.disabled=true);
    try{
      const result=await boundary(handler);
      if(!result.ok)this.status.textContent=storageError(result,"LOCAL_DELETION_FAILED",
        "データの削除操作を続けられませんでした。削除状況を確認してください。");
    }
    finally{this.busy=false;this.dialog.querySelectorAll("button,input").forEach(node=>node.disabled=false);}
  }
  page(title) {
    this.dialog.replaceChildren(element("h2",title));
    this.status=element("p");this.status.setAttribute("role","status");this.dialog.append(this.status);
  }
  async open() {
    if(this.dialog.open)return;
    this.changed=false;this.onOpen();this.page("データ削除");this.dialog.showModal();
    await this.run(async()=>{
      const {control}=await this.service.status();
      if(control.pending){this.recovery(control.pending);return;}
      await this.select();
    });
    if(!this.dialog.querySelector("button"))this.action("閉じる",()=>this.dialog.close());
  }
  async select() {
    this.page("削除するデータを選択");
    const fields=element("fieldset"),checks=[];this.dialog.append(fields);
    for(const option of await this.service.options()){
      this.labels.set(option.id,option.label);
      const label=element("label"),input=element("input");input.type="checkbox";input.value=option.id;
      label.append(input,document.createTextNode(option.label));fields.append(label,element("br"));checks.push(input);
    }
    const assets=element("fieldset");assets.append(element("legend","取込素材（個別選択）"));this.dialog.append(assets);
    const queued = element("fieldset");
    const showQueued = async checked => {
      const choices = await this.service.queueChoices();
      queued.replaceChildren(element("legend", "配置待ちの取り込み（個別選択）"));
      for (const {path, name, size} of choices) {
        const label = element("label");
        const input = element("input");
        input.type = "checkbox";
        input.value = path;
        input.checked = checked;
        label.append(input, document.createTextNode(`${name}（${size.toLocaleString("ja-JP")} バイト）`));
        queued.append(label, element("br"));
      }
    };
    queued.append(element("legend", "配置待ちの取り込み（個別選択）"));
    this.dialog.append(queued);
    this.action("配置待ちの一覧を取得", () => showQueued(false));
    let paths=[];
    this.action("素材の一覧を取得",async()=>{
      paths=await this.service.choices();assets.replaceChildren(element("legend","取込素材（個別選択）"));
      for(const path of paths){const label=element("label"),input=element("input");input.type="checkbox";input.value=path;label.append(input,document.createTextNode(path));assets.append(label,element("br"));}
      this.status.textContent=`${paths.length}件。素材区分と対象Pathを選択してください。`;
    });
    this.action("全区分・全素材を選択",async()=>{
      const all=await this.service.choices();paths=all;
      assets.replaceChildren(element("legend","取込素材（個別選択）"));
      for(const path of paths){const label=element("label"),input=element("input");input.type="checkbox";input.value=path;input.checked=true;label.append(input,document.createTextNode(path));assets.append(label,element("br"));}
      await showQueued(true);
      checks.forEach(input=>input.checked=true);
    });
    this.action("確認へ",async()=>{
      const categories=checks.filter(input=>input.checked).map(input=>input.value);
      const assetPaths=categories.includes("assets")?[...assets.querySelectorAll("input:checked")].map(input=>input.value):[];
      if (categories.includes("queued_imports")) assetPaths.push(
        ...[...queued.querySelectorAll("input:checked")].map(input => input.value));
      this.confirm(await this.service.preview({categories,assetPaths}));
    });
    this.action("取消",()=>this.dialog.close());
  }
  confirm(plan) {
    this.page("削除内容の確認");
    this.dialog.append(element("p","この操作は取り消せません。選択していないデータとゲームの配布物は残ります。"));
    const list=element("ul");
    for(const item of plan.summary){
      const targets=item.category==="currency"
        ? item.targets.map(({item_id,before})=>`Item #${item_id}（残高 ${before}）`).join("、")
        : item.targets.length?JSON.stringify(item.targets):"";
      list.append(element("li",`${item.label} (${item.category}): ${item.count}件 — ${item.after}${targets?" / "+targets:""}`));
    }
    for(const file of plan.files)list.append(element("li",`${file.path} (${file.size} bytes)`));
    const queued = plan.files.filter(file => file.category === "queued_imports");
    if (queued.length) {
      const size = queued.reduce((bytes, file) => bytes + BigInt(file.size), 0n);
      list.append(element("li", `配置待ち ${queued.length} 件・${size.toLocaleString("ja-JP")} バイト。再取込には元データの選択が必要です。`));
    }
    this.dialog.append(list);
    this.action("確認したデータを削除",async()=>{
      try{this.result(await this.service.execute(plan));}
      catch(error){const {control}=await this.service.status();if(control.pending)this.recovery(control.pending);throw error;}
    });
    this.action("選び直す",()=>this.select());this.action("取消",()=>this.dialog.close());
  }
  recovery(journal) {
    this.page("未完了の削除があります");
    this.dialog.append(element("p",`${journal.categories.map(category=>this.labels.get(category)??"アイテム残高").join("、")}のうち、未完了の項目だけを再試行します。`));
    this.action("未完了分を再試行",async()=>this.result(await this.service.resume()));
    this.action("閉じる",()=>this.dialog.close());
  }
  result(result) {
    this.changed=true;this.page(result.complete?"選択したデータの削除が完了しました":"一部の削除が未完了です");
    const list=element("ul");
    for(const item of result.results){
      const detail={category:item.category,path:item.path,error:item.error};
      const status=item.ok?"完了":item.code==="LOCAL_DELETION_FILE_CHANGED"
        ? userError(item.code,"確認した後にファイルが変更されたため、削除できませんでした。",detail)
        : storageError(item,"LOCAL_DELETION_ITEM_FAILED","削除できませんでした。",detail);
      const label=this.labels.get(item.category)??"アイテム残高";
      const target=item.category==="assets"?`${label}（${item.path}）`:label;
      list.append(element("li",`${target}：${status}`));
    }
    this.dialog.append(list);
    if(!result.complete)this.action("未完了分を再試行",async()=>this.result(await this.service.resume()));
    this.action("閉じる",()=>this.dialog.close());
  }
  destroy(){this.button.remove();this.dialog.remove();}
}
