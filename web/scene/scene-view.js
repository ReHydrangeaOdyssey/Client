import {rustCore} from "../shared/rust-core.js";
import {SceneInput} from "./scene-input.js";
import {multiplyBatch} from "../graphics/sprite-animation.js";
import {UsmPlayer} from "../video/usm-player.js";
import {fail, ok} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {transform, imageGeometry} from "../graphics/scene-geometry.js";
import {disposeSceneResources, invalidateSceneAudio, invalidateSceneModel, loadSceneModel, prepareSceneAudio} from "./scene-resources.js";
export {confirmCriticalSceneFiles} from "./scene-resources.js";

export class SceneView {
  #destroyed = false;

  constructor(renderer, assets, {
    setLoading = () => {},
    onError = () => {},
    checkEntry = () => ok(null),
    isCurrent = () => true,
    audio = null,
    onCommit = () => {},
    requireVisibleAssets = false,
  } = {}) {
    this.renderer = renderer;
    this.assets = assets;
    this.setLoadingUI = setLoading;
    this.onError = onError;
    this.checkEntry = checkEntry;
    this.isDistributionCurrent = ticket => !this.#destroyed && isCurrent(ticket);
    this.isCurrent = this.isDistributionCurrent;
    this.current = null;
    this.loading = false;
    this.sequence = 0;
    this.audio = audio;
    this.onCommit = onCommit;
    this.requireVisibleAssets = requireVisibleAssets;
    this.videos = new Set();
    this.dynamic = new Map();
    this.questField = null;
    this.input = new SceneInput(this);
    this.onAssetInvalidated = event => {
      const {detail} = event;
      this.audio?.invalidateAsset?.(detail);
      const state = this.current;
      if (!state || state.disposed) return;
      // The decoder publishing this notification may still be resolving a new resource.
      queueMicrotask(() => {
        if (this.current !== state || state.disposed) return;
        try {
          this.refreshInvalidatedAssets(state, detail.path);
          const invalidatedAudio = invalidateSceneAudio(state, detail.path);
          const desiredBgm = state.pendingBgmReference ?? state.bgmReference;
          if (invalidatedAudio.includes(desiredBgm)) {
            void this.switchBgm(desiredBgm.slice("bgm.".length)).then(result => {
              if (!result.ok && this.current === state && result.error !== "permission_pending")
                this.onError(result.error, "AUDIO_PLAYBACK_FAILED");
            }).catch(error => {
              if (this.current === state) this.onError(error.message, "AUDIO_PLAYBACK_FAILED");
            });
          }
        }
        catch (error) { this.onError(error.message, "SCENE_ASSET_LOAD_FAILED"); }
      });
    };
    this.assets.assetEvents?.addEventListener("asset_invalidated", this.onAssetInvalidated);
  }

  refreshInvalidatedAssets(state, path) {
    let changed = false;
    for (const model of state.models.values()) {
      if (!model.assetReads?.paths.has(path)) continue;
      invalidateSceneModel(state, model, this.renderer);
      changed = true;
    }
    for (const video of this.videos) {
      if (video.assetReads?.paths.has(path)) video.stop();
    }
    if (changed) this.refresh();
  }

  setLoading(value, overlay = true) {
    this.loading = value;
    this.cancelPointer();
    this.setLoadingUI(value && overlay);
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
  async validateCritical(scene, assets, {signal} = {}) {
    const prepared = await this.prepare(scene, null, {assets, criticalOnly: true, signal});
    if (!prepared.ok) return prepared;
    await this.dispose(prepared.value);
    return ok(null);
  }
  async prepare(scene,ticket,{assets=this.assets,criticalOnly=false,bgm,signal}={}) {
    const state={scene,ticket,assets,signal,core:new (rustCore().SceneViewCore)(),models:new Map(),ready:new Set(),images:new Set(),animations:new Set(),audio:new Map(),disposed:false,groups:new Map(),overrides:new Map()};
    try {
      const selected = this.selectBgm(scene, bgm);
      if (!selected.ok) {
        await this.dispose(state);
        return selected;
      }
      this.sync(state, this.logic(state, "initialize", scene));
      const required = new Set(scene.critical);
      if (this.requireVisibleAssets) {
        for (const [reference, visible] of this.presentation(state)) {
          if (visible) required.add(reference);
        }
        if (selected.value !== null) required.add(selected.value);
      }
      const eager = new Set(required);
      const prefetch = !criticalOnly && !this.requireVisibleAssets;
      if (prefetch) for (const reference of scene.prefetch ?? []) eager.add(reference);
      for (const model of state.models.values()) {
        if (eager.has(model.ref) || (prefetch && model.prefetch)) this.load(state, model);
      }
      for (const reference of required) prepareSceneAudio(state, reference);
      if (!criticalOnly) {
        if (prefetch) for (const reference of scene.prefetch ?? []) prepareSceneAudio(state, reference);
        if (selected.value !== null) prepareSceneAudio(state, selected.value);
      }
      for (const ref of required) {
        await (state.models.get(ref)?.pending ?? state.audio.get(ref));
        signal?.throwIfAborted();
        if (!state.ready.has(ref)) {
          const audioError = state.audioErrors?.get(ref);
          const model = state.models.get(ref);
          const detail = model?.error ?? audioError?.message ?? "resource unavailable";
          const kind = ref.slice(0, ref.indexOf("."));
          const audioPath = state.scene.assets[kind]?.[ref.slice(kind.length + 1)]?.file;
          const failure = model?.loadFailure;
          await this.dispose(state);
          return {...fail(ref + ": " + detail), scene:scene.scene, reference:ref,
            path:failure?.path ?? audioError?.assetPath ?? audioPath, exception:failure?.exception ?? audioError,
            code:failure?.supportCode ?? audioError?.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
        }
      }
      if (!criticalOnly && selected.value !== null) {
        state.bgmReference = selected.value;
        state.selectedBgm = await state.audio.get(selected.value);
        signal?.throwIfAborted();
        state.bgmError = state.audioErrors?.get(selected.value);
        if (state.selectedBgm) {
          try {
            state.preparedBgm = await this.audio?.prepareBgmPlayback?.(state.selectedBgm, signal);
          } catch (error) {
            signal?.throwIfAborted();
            if (required.has(selected.value)) {
              await this.dispose(state);
              return {...fail(selected.value + ": " + error.message), scene:scene.scene, reference:selected.value,
                path:error.assetPath ?? scene.assets.bgm[selected.value.slice("bgm.".length)]?.file, exception:error,
                code: error.supportCode ?? "SCENE_REQUIRED_ASSET_UNAVAILABLE"};
            }
            state.selectedBgm = null;
            state.bgmError = error;
          }
        }
      }
      return ok(state);
    }catch(error){await this.dispose(state);return fail(error.message);}
  }
  load(state, model, {retry = false} = {}) {
    if (retry && model.error) {
      model.error = null;
      model.loadFailure = null;
      model.pending = null;
    }
    return model.pending ??= Promise.resolve().then(() => {
      if (!state.disposed) return loadSceneModel(this, state, model, state.assets);
    });
  }
  buttonData(reference) {
    const model = this.current?.models.get(reference);
    if (model?.kind === "button" &&
        this.renderer.nodes.some(node => node.ref === reference && node.interactive)) {
      return model.data;
    }
  }
  presentation(state) {
    const value = this.logic(state, "visibility");
    state.groupVisibility = new Map(value.groupVisibility);
    return new Map(value.visible);
  }
  refresh(pendingEffects) {
    const state=this.current;if(!state||state.disposed)return;
    const visible=this.presentation(state),nodes=[];let running=false;
    const pointer = this.pointer;
    const pressedReference = pointer?.ref;
    const sprites = [];
    const background=state.models.get("background.main");
    for(const model of [background,...state.order].filter(Boolean)) {
      if (!visible.get(model.ref)) continue;
      if (!model.pending) this.load(state, model);
      if(model.animation){
        this.appendSpriteNodes(state, sprites, pressedReference, nodes);
        const time=this.logic(state,"animationTime",model.ref,performance.now());
        if (time.first && model.data.se) {
          const reference = "se." + model.data.se;
          if (pendingEffects) pendingEffects.push(reference);
          else this.playAudio(state, reference, "se");
        }
        const evaluated=model.animation.evaluate(time.seconds);
        running||=!evaluated.finished;
        if (evaluated.nodes.length) {
          const matrices = multiplyBatch(evaluated.nodes.map(part => [model.matrix, part.matrix]));
          const scrolled = this.logic(state, "scrollNodes", model.ref,
            evaluated.nodes.map((part, index) => ({matrix:matrices[index], clip:part.clip})));
          for (const [index, part] of evaluated.nodes.entries()) {
            nodes.push({...part, ref:model.ref, ...scrolled[index]});
          }
        }
        continue;
      }
      if (model.states.size) sprites.push(model);
    }
    this.appendSpriteNodes(state, sprites, pressedReference, nodes);
    for(const [ref,item] of this.dynamic){nodes.splice(Math.min(item.layer,nodes.length),0,{...item.node,ref});}
    if (this.questField) nodes.splice(this.questField.layer, 0, ...this.questField.nodes);
    this.renderer.setNodes(nodes);
    if(running&&!this.animationFrame)this.animationFrame=requestAnimationFrame(()=>{this.animationFrame=null;try{this.refresh();}catch(error){this.onError(error.message,"SCENE_ANIMATION_FAILED");}});
    if (pointer && pressedReference !== "start_game" &&
        !nodes.some(node => node.ref === pressedReference && node.interactive)) this.cancelPointer();
  }
  appendSpriteNodes(state, models, pressedReference, nodes) {
    if (!models.length) return;
    const displays = this.logic(state, "spriteNodes", models.map(model => [model.ref, model.matrix]), pressedReference);
    for (const [index, model] of models.entries()) {
      const {sprite:display, node:geometry} = displays[index];
      const sprite = model.states.get(display.key);
      if (!sprite) continue;
      nodes.push({...sprite, ...geometry, ref:model.ref,
        button:model.kind === "button" || model.kind === "toggle button",
        interactive:display.interactive && state.ready.has(model.ref)});
    }
    models.length = 0;
  }
  commit(state, _previous, drawCurrent) {
    if(state.disposed||this.renderer.lost)return fail("Scene is no longer drawable");
    const old=this.current,oldDynamic=this.dynamic,oldField=this.questField;
    const pendingEffects = [];
    this.cancelPointer();this.current=state;this.dynamic=new Map();this.questField=state.questField ?? null;
    try {
      this.refresh(pendingEffects);
      if (drawCurrent && !drawCurrent()) throw new Error("Scene準備要求が失効しました");
    } catch (error) {
      this.current = old;
      this.dynamic = oldDynamic;
      this.questField = oldField;
      try {
        if (old) this.refresh();
        else this.renderer.setNodes([]);
      } catch (restoreError) {
        return fail(`${error.message}\n画面の復元にも失敗しました: ${restoreError.message}`);
      }
      return fail(error.message);
    }
    if (state.scene.scene === "loading") state.firstDrawAt = performance.now();
    for(const video of [...this.videos])video.stop();this.videos.clear();this.dynamic.clear();
    if (old) old.bgmRequest = null;
    this.audio?.transition(state.selectedBgm?.hash ?? null, Boolean(state.bgmError));
    if (state.selectedBgm) {
      const prepared = state.preparedBgm;
      state.preparedBgm = null;
      const isCurrent = () => this.current === state && !state.disposed;
      this.audio?.play(state.selectedBgm, "bgm", prepared, isCurrent).catch(error => {
        if (isCurrent()) this.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED");
      });
    } else if (state.bgmError) {
      this.onError(state.bgmError.message, state.bgmError.supportCode ?? "AUDIO_PLAYBACK_FAILED");
    }
    for (const reference of pendingEffects) this.playAudio(state, reference, "se");
    this.onCommit(state.scene.scene);
    if(old)this.dispose(old);
    for (const model of state.models.values()) {
      if (model.error) this.onError(model.ref + ": " + model.error, "SCENE_ASSET_LOAD_FAILED",
        {...model.loadFailure, reference:model.ref, scene:state.scene.scene});
    }
    return ok(null);
  }
  async dispose(state) {
    if(state.disposed)return;
    state.disposed=true;state.core.free();
    state.preparedBgm?.dispose();
    disposeSceneResources(state, this.renderer);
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
  async toggle(ref, activationCurrent = () => true) {
    const state = this.current;
    const current = () => this.current === state && !state.disposed && !this.loading && activationCurrent();
    if (!state?.models.has(ref) || !current() || this.toggleBusy) return fail("Toggle unavailable");
    this.toggleBusy=true;
    try{
      const plan = this.command(state,"togglePlan",ref);
      if (!plan.ok) return plan;
      for (const reference of plan.value) {
        const child=state.models.get(reference);
        await this.load(state, child, {retry:true});
        if (!current()) return fail("Stale toggle activation");
        if (child.error) return {...fail(reference + ": " + child.error), code:"SCENE_ASSET_LOAD_FAILED",
          ...child.loadFailure, reference, scene:state.scene.scene};
      }
      if (!current()) return fail("Stale toggle activation");
      const currentPlan = this.command(state,"togglePlan",ref);
      if (!currentPlan.ok) return currentPlan;
      if (currentPlan.value.some(reference => !state.ready.has(reference))) return fail("Stale toggle activation");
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

  #isCurrentBgmRequest(state, request) {
    return this.current === state && !state.disposed && state.bgmRequest === request;
  }

  async switchBgm(name, signal) {
    const state = this.current;
    if (!state || state.disposed || typeof name !== "string" || signal?.aborted)
      return fail("Scene BGM request is unavailable");
    const selected = this.selectBgm(state.scene, name);
    if (!selected.ok) return selected;
    const request = state.bgmRequest = Symbol();
    state.pendingBgmReference = selected.value;
    const isCurrent = () => this.#isCurrentBgmRequest(state, request) && !signal?.aborted;
    try {
      const resource = await prepareSceneAudio(state, selected.value);
      if (!isCurrent()) return fail("Scene BGM request is stale");
      if (!resource) return fail(state.audioErrors?.get(selected.value)?.message ?? "Scene BGM is unavailable");
      const prepared = await this.audio?.prepareBgmPlayback?.(resource);
      if (!isCurrent()) {
        prepared?.dispose();
        return fail("Scene BGM request is stale");
      }
      const playing = await this.audio?.play(resource, "bgm", prepared, isCurrent) ?? ok(null);
      if (isCurrent() && (playing.ok || playing.error === "permission_pending")) state.bgmReference = selected.value;
      return playing;
    } catch (error) {
      return fail(error.message ?? error);
    } finally {
      if (state.bgmRequest === request) state.pendingBgmReference = null;
    }
  }

  playAudio(state, reference, kind) {
    const isCurrent = () => this.current === state && !state.disposed;
    return prepareSceneAudio(state, reference)?.then(resource => {
      if (!isCurrent()) return;
      if (resource) return this.audio?.play(resource, kind, null, isCurrent);
      const error = state.audioErrors?.get(reference);
      if (error && error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError") {
        reportError(error.supportCode ?? "SCENE_AUDIO_PREPARATION_FAILED", {
          component:"scene", operation:"prepare_audio", exception:error, occurrence:error,
          detail:{stage:"prepare_audio", data_type:kind, diagnostic:"scene_audio_preparation_failed"},
        });
      }
    }).catch(error => {
      if (isCurrent()) this.onError(error.message, error.supportCode ?? "AUDIO_PLAYBACK_FAILED");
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
    const reads = state.assets.trackAssetReads(state.signal);
    player.assetReads = reads;
    try {
      await state.assets.decodeVideo(file, reads.signal, blob => player.prepare(blob, options), () => player.stop());
      if (this.current !== state || state.disposed) throw new Error("Stale video request");
      this.videos.add(player);
      await player.play();
      return player;
    }
    catch(error){player.stop();this.videos.delete(player);throw error;}
    finally { reads.finish(); }
  }
  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.assets.assetEvents?.removeEventListener("asset_invalidated", this.onAssetInvalidated);
    if (this.animationFrame != null) cancelAnimationFrame(this.animationFrame);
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
