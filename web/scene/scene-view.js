import {rustCore} from "../shared/rust-core.js";
import {SceneInput} from "./scene-input.js";
import {multiply} from "../graphics/sprite-animation.js";
import {UsmPlayer} from "../video/usm-player.js";
import {fail, ok} from "../shared/io.js";
import {transform, imageGeometry, windowGeometry} from "../graphics/scene-geometry.js";
import {confirmPlistSpriteFiles} from "../graphics/plist-sprite.js";
import {confirmAnimationFiles} from "../graphics/animation-assets.js";

function imageStates(model) {
  if (model.kind === "button") return ["idle", "on push"];
  if (model.kind === "toggle button") return ["off", "on"];
  return ["normal"];
}

function imageSource(model, state) {
  const source = state === "normal" ? model.data : model.data.state?.[state];
  if (!source || (state !== "normal" && !source.source && !source.uv))
    throw new Error("Missing image state: " + state);
  return source;
}

export async function confirmCriticalSceneFiles(scene, assets) {
  const core = new (rustCore().SceneViewCore)();
  let snapshot;
  try {
    snapshot = JSON.parse(core.call("initialize", JSON.stringify([scene])));
  } finally {
    core.free();
  }
  if (!snapshot.ok) return {...snapshot, code:"SCENE_DATA_INVALID"};
  const models = new Map(snapshot.value.models);
  for (const ref of scene.critical) {
    let sources;
    const model = models.get(ref);
    try {
      if (model?.kind === "animation") sources = [model.data];
      else if (model) sources = imageStates(model).map(state => imageSource(model, state));
      else {
        const dot = ref.indexOf(".");
        sources = [scene.assets[ref.slice(0, dot)]?.[ref.slice(dot + 1)]];
      }
      for (const source of sources) {
        const path = source?.source?.plist ?? source?.file;
        if (typeof path !== "string") return {...fail(ref), code:"SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        try {
          if (model?.kind === "animation") await confirmAnimationFiles(source, assets);
          else if (source.source) await confirmPlistSpriteFiles(source.source, assets);
          else await assets.file(path);
        } catch (error) {
          return {...fail(error.message), path:error.assetPath ?? path, code:error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
    } catch (error) {
      return {...fail(error.message), path:ref, code:"SCENE_DATA_INVALID"};
    }
  }
  return ok(null);
}

export class SceneView {
  constructor(renderer, assets, {
    setLoading = () => {},
    onError = () => {},
    checkEntry = () => ok(null),
    isCurrent = () => true,
    audio = null,
    onCommit = () => {},
  } = {}) {
    this.renderer = renderer;
    this.assets = assets;
    this.setLoadingUI = setLoading;
    this.onError = onError;
    this.checkEntry = checkEntry;
    this.isCurrent = isCurrent;
    this.current = null;
    this.loading = false;
    this.sequence = 0;
    this.audio = audio;
    this.onCommit = onCommit;
    this.videos = new Set();
    this.dynamic = new Map();
    this.questField = null;
    this.input = new SceneInput(this);
  }

  setLoading(value) {
    this.loading = value;
    this.cancelPointer();
    this.setLoadingUI(value);
  }

  command(state, method, ...args) { return JSON.parse(state.core.call(method, JSON.stringify(args))); }
  logic(state, method, ...args) {
    const result = this.command(state, method, ...args);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  sync(state, snapshot = this.logic(state, "snapshot")) {
    for (const [ref, model] of snapshot.models) {
      if (state.models.has(ref)) Object.assign(state.models.get(ref), model);
      else state.models.set(ref, {...model,states:new Map()});
    }
    state.groups = new Map(snapshot.groups);
    state.overrides = new Map(Object.entries(snapshot.overrides));
    state.order = snapshot.order.map(ref => state.models.get(ref));
  }
  async validateCritical(scene, assets) {
    const prepared = await this.prepare(scene, null, {assets, criticalOnly: true});
    if (!prepared.ok) return prepared;
    await this.dispose(prepared.value);
    return ok(null);
  }
  async prepare(scene,ticket,{assets=this.assets,criticalOnly=false,bgm}={}) {
    const state={scene,ticket,core:new (rustCore().SceneViewCore)(),models:new Map(),ready:new Set(),images:new Set(),animations:new Set(),audio:new Map(),disposed:false,groups:new Map(),overrides:new Map()};
    try {
      const selected = this.selectBgm(scene, bgm);
      if (!selected.ok) {
        await this.dispose(state);
        return selected;
      }
      this.sync(state, this.logic(state, "initialize", scene));
      const critical = criticalOnly ? new Set(scene.critical) : null;
      for(const model of state.models.values()){
        if(!critical||critical.has(model.ref))model.pending=this.load(state,model,assets);
      }
      for(const kind of ["bgm","se"])for(const [name,data] of Object.entries(scene.assets[kind])) {
        const ref=kind+"."+name;
        if(critical&&!critical.has(ref))continue;
        state.audio.set(ref,assets.audio(data).then(value=>{if(state.disposed){value.dispose?.();return;}state.ready.add(ref);return value;}).catch(error=>{state.audioErrors??=new Map();state.audioErrors.set(ref,error);}));
      }
      for (const ref of scene.critical) {
        await (state.models.get(ref)?.pending ?? state.audio.get(ref));
        if (!state.ready.has(ref)) {
          const audioError = state.audioErrors?.get(ref);
          const detail = state.models.get(ref)?.error ?? audioError?.message ?? "resource unavailable";
          await this.dispose(state);
          return {...fail(ref + ": " + detail), code: audioError?.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
      if (!criticalOnly && selected.value !== null) {
        state.selectedBgm = await state.audio.get(selected.value);
        state.bgmError = state.audioErrors?.get(selected.value);
      }
      return ok(state);
    }catch(error){await this.dispose(state);return fail(error.message);}
  }
  async load(state,model,assets) {
    try {
      if(model.kind==="animation"){
        const animation=await assets.animation(model.data);
        if(state.disposed){animation.dispose();return;}
        state.animations.add(animation);this.renderer.prepareImages(animation.images);
        model.animation=animation;state.ready.add(model.ref);
        if(this.current===state)this.refresh();
        return;
      }
      for(const key of imageStates(model)) {
        const source=imageSource(model,key);
        const image=await assets.image(source);
        if(state.disposed){image.close?.();return;}
        state.images.add(image);
        const geometry=model.kind==="window"?windowGeometry(image,model.data):imageGeometry(image,source);
        this.renderer.prepareImages([image]);model.states.set(key,{image,geometry});
      }
      state.ready.add(model.ref);
    }catch(error){model.error=error.message;if(this.current===state)this.onError(model.ref+": "+model.error,"SCENE_ASSET_LOAD_FAILED");}
    if(this.current===state&&!state.disposed)this.refresh();
  }
  presentation(state) {
    const value = this.logic(state, "visibility");
    state.groupVisibility = new Map(value.groupVisibility);
    return new Map(value.visible);
  }
  refresh() {
    const state=this.current;if(!state||state.disposed)return;
    const visible=this.presentation(state),nodes=[];let running=false;
    const background=state.models.get("background.main");
    for(const model of [background,...state.order].filter(Boolean)) {
      if(model.animation&&visible.get(model.ref)){
        const time=this.logic(state,"animationTime",model.ref,performance.now());
        if(time.first&&model.data.se)this.playAudio(state,"se."+model.data.se,"se");
        const evaluated=model.animation.evaluate(time.seconds);
        running||=!evaluated.finished;
        for(const part of evaluated.nodes){const node={...part,ref:model.ref,matrix:multiply(model.matrix,part.matrix)};
          this.applyScroll(state,model,node);nodes.push(node);}
        continue;
      }
      const display=this.logic(state,"sprite",model.ref,this.pointer?.ref);
      const sprite=model.states.get(display.key);if(!sprite||!visible.get(model.ref))continue;
      const node={...sprite,ref:model.ref,matrix:[...model.matrix],interactive:display.interactive};
      this.applyScroll(state,model,node);
      nodes.push(node);
    }
    for(const [ref,item] of this.dynamic){nodes.splice(Math.min(item.layer,nodes.length),0,{...item.node,ref});}
    if (this.questField) nodes.splice(this.questField.layer, 0, ...this.questField.nodes);
    this.renderer.setNodes(nodes);
    if(running&&!this.animationFrame)this.animationFrame=requestAnimationFrame(()=>{this.animationFrame=null;try{this.refresh();}catch(error){this.onError(error.message,"SCENE_ANIMATION_FAILED");}});
    if(this.pointer&&!nodes.some(n=>n.ref===this.pointer.ref&&n.interactive))this.cancelPointer();
  }
  applyScroll(state,model,node) {
    Object.assign(node,this.logic(state,"scrollNode",model.ref,{matrix:node.matrix,clip:node.clip}));
  }
  commit(state) {
    if(state.disposed||this.renderer.lost)return fail("Scene is no longer drawable");
    const old=this.current,oldDynamic=this.dynamic,oldField=this.questField;
    this.cancelPointer();this.current=state;this.dynamic=new Map();this.questField=state.questField ?? null;
    try{this.refresh();}catch(error){this.current=old;this.dynamic=oldDynamic;this.questField=oldField;if(old)this.refresh();return fail(error.message);}
    for(const video of [...this.videos])video.stop();this.videos.clear();this.dynamic.clear();
    if (old) old.bgmRequest = null;
    this.audio?.transition(state.selectedBgm?.hash ?? null, Boolean(state.bgmError));
    this.onCommit(state.scene.scene);
    if(old)this.dispose(old);
    if (state.selectedBgm) {
      const request = state.bgmRequest = Symbol();
      queueMicrotask(() => {
        if (this.current === state && !state.disposed && state.bgmRequest === request)
          this.audio?.play(state.selectedBgm, "bgm").catch(error =>
            this.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED"));
      });
    } else if (state.bgmError) {
      this.onError(state.bgmError.message, state.bgmError.supportCode ?? "AUDIO_PLAYBACK_FAILED");
    }
    for(const model of state.models.values())if(model.error)this.onError(model.ref+": "+model.error,"SCENE_ASSET_LOAD_FAILED");
    return ok(null);
  }
  async dispose(state) {
    if(state.disposed)return;
    state.disposed=true;state.core.free();
    for(const image of state.images){this.renderer.release(image);image.close?.();}state.images.clear();
    for(const animation of state.animations){for(const image of animation.images)this.renderer.release(image);animation.dispose();}state.animations.clear();
    for(const promise of state.audio.values())promise.then(value=>value?.dispose?.());
  }
  applyEvents(events) {
    const state=this.current;if(!state)return fail("No active Scene");
    const result=this.command(state,"events",events);if(!result.ok)return result;
    this.sync(state);this.refresh();return ok(null);
  }
  setQuestField(state, layer, nodes) {
    if (!state || state !== this.current || state.disposed) return fail("Questの描画先が更新されました。");
    if (!Number.isSafeInteger(layer) || layer < 0 || !Array.isArray(nodes)) return fail("Questの描画レイヤーが不正です。");
    const previous = this.questField;
    this.questField = {layer, nodes};
    try {
      this.refresh();
      return ok(null);
    } catch (error) {
      this.questField = previous;
      this.refresh();
      return fail(error.message);
    }
  }
  async toggle(ref) {
    const state=this.current,model=state?.models.get(ref);if(!model||this.loading||this.toggleBusy)return fail("Toggle unavailable");
    this.toggleBusy=true;
    try{
      for(const reference of this.logic(state,"togglePlan",ref)) {
        const child=state.models.get(reference);
        await child.pending;if(child.error)return fail(child.error);
      }
      if(this.current!==state||state.disposed)return fail("Stale toggle activation");
      const changed=this.command(state,"toggle",ref);if(!changed.ok)return changed;
      this.sync(state);this.cancelPointer();this.refresh();return changed;
    }finally{this.toggleBusy=false;}
  }
  scroll(group,x,y) {
    if(!this.current)return fail("Invalid scroll request");
    const result=this.command(this.current,"scroll",group,x,y);if(!result.ok)return result;
    this.sync(this.current);this.cancelPointer();this.refresh();return result;
  }
  setButtonEnabled(reference, enabled) {
    if(!this.current)return fail("Invalid button enable request");
    const result=this.command(this.current,"enable",reference,enabled);if(!result.ok)return result;
    this.sync(this.current);
    if(!enabled&&this.pointer?.ref===reference)this.cancelPointer();
    this.refresh();return result;
  }
  get pointer() { return this.input.pointer; }
  cancelPointer() { this.input.cancel(); }

  selectBgm(scene, name) {
    return JSON.parse(rustCore().select_scene_bgm(JSON.stringify(scene.assets.bgm), name));
  }

  async switchBgm(name, signal) {
    const state = this.current;
    if (!state || state.disposed || typeof name !== "string" || signal?.aborted)
      return fail("Scene BGM request is unavailable");
    const selected = this.selectBgm(state.scene, name);
    if (!selected.ok) return selected;
    const request = state.bgmRequest = Symbol();
    const resource = await state.audio.get(selected.value);
    if (this.current !== state || state.disposed || state.bgmRequest !== request || signal?.aborted)
      return fail("Scene BGM request is stale");
    if (!resource) return fail(state.audioErrors?.get(selected.value)?.message ?? "Scene BGM is unavailable");
    try {
      return await this.audio?.play(resource, "bgm") ?? ok(null);
    } catch (error) {
      return fail(error.message ?? error);
    }
  }

  playAudio(state, reference, kind) {
    state.audio.get(reference)?.then(resource => {
      if (resource && this.current === state && !state.disposed) {
        this.audio?.play(resource, kind).catch(error => this.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED"));
      }
    });
  }
  async playVideo(file,placement,layer,options={}) {
    if(!this.current||!this.audio||!Number.isInteger(layer)||layer<0)throw new Error("Video placement is required");
    const state=this.current,matrix=transform(placement),ref="video."+(++this.sequence);
    let surface=null;
    const player=new UsmPlayer(this.audio,{onError:detail=>this.onError(detail,"VIDEO_PLAYBACK_FAILED"),onStatus:options.onStatus,
      onFrame:frame=>{
        if(this.current!==state||state.disposed)return;
        if(!surface||surface.width!==frame.displayWidth||surface.height!==frame.displayHeight){if(surface)this.renderer.release(surface);surface=new OffscreenCanvas(frame.displayWidth,frame.displayHeight);}
        surface.getContext("2d").drawImage(frame,0,0);
        this.renderer.release(surface);
        this.dynamic.set(ref,{layer,node:{image:surface,geometry:imageGeometry(surface,{}),matrix,interactive:false}});this.refresh();
      }});
    const stop=player.stop.bind(player);
    player.stop=()=>{stop();if(surface)this.renderer.release(surface);surface=null;this.dynamic.delete(ref);this.videos.delete(player);if(this.current===state&&!state.disposed)this.refresh();};
    try{await player.prepare(await this.assets.file(file),options);this.videos.add(player);if(this.current!==state||state.disposed)throw new Error("Stale video request");await player.play();return player;}
    catch(error){player.stop();this.videos.delete(player);throw error;}
  }
  destroy() {
    cancelAnimationFrame(this.animationFrame);
    this.animationFrame = null;
    for (const video of [...this.videos]) video.stop();
    this.videos.clear();
    this.dynamic.clear();
    this.questField = null;
    this.input.destroy();
    if (this.current) this.dispose(this.current);
    this.current = null;
    this.renderer.destroy();
  }
}
