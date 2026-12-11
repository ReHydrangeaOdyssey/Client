import {parseExportJson,prepareArmaturePose,hitTiming} from "./sprite-animation.js";
import {parseWidgets,prepareWidgetPose} from "./widget-animation.js";
import {inspectPlistAtlas, loadPlistAtlas} from "./plist-sprite.js";
import {assetPolicy, decodeAssetBytes, digest} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";

function plan(method,...args) {
  return readPlan(rustCore().animation_assets(method,JSON.stringify(args)));
}
function readPlan(response) {
  return planValue(JSON.parse(response));
}
function planValue(result) {
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
export class AnimationDependencies {
  #atlases = new Map();
  #paths = new Set();
  #dependencyResolver;
  #spriteIndex;
  constructor(file,assets,inspect=false,signal){this.file=file;this.assets=assets;this.inspect=inspect;this.signal=signal;this.images=new Map();this.structureAtlases=[];this.checked=new Set();}
  async initialize(){
    for (const ext of ["plist","png","jpg"]) {
      this.signal?.throwIfAborted();
      for (const path of await this.assets.paths(ext,true)) this.#paths.add("./assets/"+path);
    }
    this.#dependencyResolver?.free();
    this.#dependencyResolver = undefined;
  }
  resolve(reference, base = this.file) {
    if (base !== this.file || typeof reference !== "string") {
      const result = assetPolicy("resolve", reference, base, [...this.#paths]);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    }
    this.#dependencyResolver ??= new (rustCore().AnimationDependencyCore)(base, [...this.#paths]);
    return readPlan(this.#dependencyResolver.resolve(reference));
  }
  async atlas(path) {
    this.signal?.throwIfAborted();
    if(this.#atlases.has(path))return;
    const loader = this.inspect ? inspectPlistAtlas : loadPlistAtlas;
    let atlas;
    try { atlas = await loader({plist:path},this.assets,this.signal); }
    catch (error) { throw Object.assign(error, {assetPath:error.assetPath ?? path}); }
    if (this.registerAtlas(path, atlas)) {
      this.structureAtlases.push(new Uint8Array(atlas.structureBytes));
    } else {
      atlas.dispose?.();
    }
  }
  registerAtlas(path, atlas) {
    if (this.#atlases.has(path)) return false;
    this.#spriteIndex ??= new (rustCore().AnimationSpriteCore)();
    this.#spriteIndex.add_atlas(path, [...atlas.frames.keys()]);
    this.#atlases.set(path,atlas);
    return true;
  }
  async sprite(name,plist=null) {
    this.signal?.throwIfAborted();
    if(typeof name!=="string"||!name)throw new Error("Missing display image");
    const scope=plist?this.resolve(plist):null;if(plist&&!scope)throw new Error("Unresolved display atlas");
    if(scope)await this.atlas(scope);
    this.signal?.throwIfAborted();
    this.#spriteIndex ??= new (rustCore().AnimationSpriteCore)();
    const selected=readPlan(this.#spriteIndex.select(name,scope ?? undefined));
    if (selected.atlas) {
      if (this.inspect) return;
      const {path, frame} = selected.atlas;
      const key = path + "#" + frame;
      if (!this.images.has(key)) this.images.set(key, await this.#atlases.get(path).sprite(frame));
      return this.images.get(key);
    }
    for (const candidate of selected.candidates) {
      const file = this.resolve(candidate);
      if (!file) continue;
      if (this.inspect) return this.confirmFile(file);
      if (!this.images.has(file)) this.images.set(file, await this.assets.image({file}, {signal:this.signal}));
      return this.images.get(file);
    }
    throw new Error("Unresolved animation image");
  }
  async confirmFile(file) {
    this.signal?.throwIfAborted();
    if (this.checked.has(file)) return;
    try { await this.assets.file(file, {signal:this.signal}); }
    catch (error) { throw Object.assign(error, {assetPath:file}); }
    this.checked.add(file);
  }
  dispose(){
    this.#dependencyResolver?.free();
    this.#dependencyResolver = undefined;
    this.#spriteIndex?.free();
    this.#spriteIndex = undefined;
    for(const atlas of this.#atlases.values())atlas.dispose?.();
    for(const image of this.images.values())image.close();
    this.#atlases.clear();
    this.images.clear();
  }
}
function geometryInput(matrix, image, px, py, fraction = 1) {
  return [matrix, image.width, image.height, px, py, fraction];
}
async function loadArmatureImages(model,deps) {
  // Validate all images in the set before publishing any part of it.
  const displays = [];
  for (const armature of model.armatures.values()) {
    for (const bone of armature.bones.values()) {
      for (const display of bone.displays) displays.push(display);
    }
  }
  if (!displays.length) return;
  const textures = plan("textureBatch", displays.map(display => display.name), [...model.textures.values()]);
  for (const [index, d] of displays.entries()) {
    if(d.type!==0)throw new Error("Unsupported animation display type: "+d.type);
    const t=planValue(textures[index]);
    const image=await deps.sprite(d.name,d.plist??t?.plist);
    if (!deps.inspect) {
      d.image = image;
      Object.assign(d,plan("dimensions",t,image.width,image.height));
    }
  }
}
async function loadDependencies(model,file,deps) {
  await deps.initialize();
  const dependencies=plan("dependencies",model.kind,model.raw,file);
  for(const ref of dependencies.atlases){const path=deps.resolve(ref);if(!path)throw new Error("Unresolved animation plist");await deps.atlas(path);}
  for(const ref of dependencies.images) {
    const path = deps.resolve(ref);
    if (!path) throw new Error("Unresolved animation texture dependency");
    if (deps.inspect) await deps.confirmFile(path);
  }
}
async function armatureRuntime(model,key,deps,selected) {
  await loadArmatureImages(model,deps);
  return armatureMovement(model.armatures.get(selected),key);
}
function armatureMovement(armature,key) {
  const movement=armature?.movements.get(key);
  if (!movement) return null;
  let prepared = null;
  const evaluate=elapsed=>{
    prepared ??= prepareArmaturePose(armature, movement);
    const result=prepared.evaluate(elapsed);
    const geometry = result.draw.length ? plan("geometryBatch", result.draw.map(d =>
      geometryInput(d.matrix, d.display.image, d.display.pX, d.display.pY))) : [];
    const nodes = result.draw.map((d, index) => ({image:d.display.image, ...geometry[index],
      tint:d.tint, blend:d.blend, interactive:false}));
    return {finished:result.finished, loopCompleted:result.loopCompleted, nodes};
  };
  evaluate.dispose = () => prepared?.dispose();
  evaluate.hitTiming=()=>hitTiming(armature);
  evaluate.hitMovements=Object.freeze([...armature.movements.values()].map(({name,sourceDuration}) =>
    Object.freeze({name,sourceDuration})));
  return evaluate;
}
async function widgetRuntime(root,key,deps) {
  const model=parseWidgets(root),action=model.actions.get(key);if(!action)throw new Error("Unknown widget action key");
  for(const node of model.nodes)if(node.image)node.sprite=await deps.sprite(node.image);
  const pose = prepareWidgetPose(model, action);
  const evaluate = elapsed=>{
    const result=pose.evaluate(elapsed);
    const geometry = result.draw.length ? plan("geometryBatch", result.draw.map(d =>
      geometryInput(d.matrix, d.node.sprite, d.node.ax, d.node.ay, d.fraction))) : [];
    const nodes = result.draw.map((d, index) => ({image:d.node.sprite, ...geometry[index],
      tint:d.tint, interactive:false}));
    return {finished:result.finished, nodes};
  };
  evaluate.dispose = pose.dispose;
  return evaluate;
}
function readAnimation(data, loaded) {
  if(typeof data.key!=="string"||!data.key)throw new Error("Animation key required");
  if (data.fingerprint !== undefined && loaded.hash !== data.fingerprint) {
    const error = new Error("Selected display model has changed");
    error.name = "StaleDisplayModelError";
    throw error;
  }
  const model=parseExportJson(loaded.bytes);
  let selected;
  if (data.armatureName !== undefined) {
    const armature = model.kind === "armature" ? model.armatures.get(data.armatureName) : null;
    if (!armature?.movements.has(data.key)) {
      const error = new Error("Movement not found in the selected armature");
      error.name = "MissingMovementError";
      throw error;
    }
    selected = data.armatureName;
  } else if (model.kind === "armature") {
    if (![...model.armatures.values()].some(armature => armature.movements.has(data.key))) {
      const error = new Error("Movement not found");
      error.name = "MissingMovementError";
      throw error;
    }
    selected = plan("armature",[...model.armatures.values()].map(a=>({name:a.name,movements:[...a.movements.keys()]})),data.key);
  }
  return {model, selected, loaded};
}
export async function confirmAnimationFiles(data, assets, signal) {
  signal?.throwIfAborted();
  const {model} = readAnimation(data, await assets.bytes(data.file, {signal}));
  const deps = new AnimationDependencies(data.file, assets, true, signal);
  try {
    await loadDependencies(model, data.file, deps);
    if (model.kind === "armature") await loadArmatureImages(model, deps);
    else {
      const widgets = parseWidgets(model.raw);
      if (!widgets.actions.has(data.key)) throw new Error("Unknown widget action key");
      for (const node of widgets.nodes) if (node.image) await deps.sprite(node.image);
    }
    signal?.throwIfAborted();
  } finally { deps.dispose(); }
}
export async function decodeAnimation(data,assets) {
  data.signal?.throwIfAborted();
  return decodeAssetBytes(assets, data.file, "scene_animation", data.signal,
    loaded => prepareAnimation(data, assets, loaded), animation => animation.dispose());
}

async function prepareAnimation(data, assets, loaded) {
  const {model, selected} = readAnimation(data, loaded);
  const deps = new AnimationDependencies(data.file,assets,false,data.signal);
  let evaluate;
  const dispose = () => {
    try { evaluate?.dispose?.(); }
    finally { deps.dispose(); }
  };
  try {
    await loadDependencies(model,data.file,deps);
    evaluate=model.kind==="armature"?await armatureRuntime(model,data.key,deps,selected):await widgetRuntime(model.raw,data.key,deps);
    if (data.structureSha256 !== undefined &&
        data.structureSha256 !== await structureFingerprint(data.file, model, loaded.bytes, deps)) {
      const error = new Error("Selected display model dependencies have changed");
      error.name = "StaleDisplayModelError";
      throw error;
    }
    data.signal?.throwIfAborted();
    return {evaluate,hitTiming:evaluate.hitTiming,hitMovements:evaluate.hitMovements,
      images:[...deps.images.values()],dispose};
  }catch(error){dispose();throw error;}
}

export async function describeDisplayModel(file, assets) {
  const prepared = await prepareDisplayModel(file, assets);
  try {
    const {fingerprint, structureSha256, armatures} = prepared;
    return {fingerprint, structureSha256, armatures};
  } finally {
    prepared.dispose();
  }
}

export async function prepareDisplayModel(file, assets, {signal} = {}) {
  signal?.throwIfAborted();
  return decodeAssetBytes(assets, file, "scene_animation", signal,
    loaded => prepareDisplayModelFromBytes(file, assets, signal, loaded), model => model.dispose());
}

async function prepareDisplayModelFromBytes(file, assets, signal, {bytes, hash}) {
  const model = parseExportJson(bytes);
  if (model.kind !== "armature") throw new Error("Display model must contain armatures");
  const deps = new AnimationDependencies(file, assets, false, signal);
  try {
    await loadDependencies(model,file,deps);
    await loadArmatureImages(model,deps);
    signal?.throwIfAborted();
    const structureSha256 = await structureFingerprint(file,model,bytes,deps);
    signal?.throwIfAborted();
    const movements = new Map();
    return {fingerprint:hash, structureSha256,
      armatures:[...model.armatures.keys()], images:[...deps.images.values()],
      movement(armature, key) {
        const source = model.armatures.get(armature);
        if (!source?.movements.has(key)) return null;
        if (!movements.has(source)) movements.set(source, new Map());
        const cache = movements.get(source);
        if (!cache.has(key)) cache.set(key, armatureMovement(source, key));
        const evaluate = cache.get(key);
        return {evaluate, hitTiming:evaluate.hitTiming, hitMovements:evaluate.hitMovements};
      },
      dispose() {
        try {
          for (const cache of movements.values()) for (const evaluate of cache.values()) evaluate.dispose();
          movements.clear();
        } finally { deps.dispose(); }
      }};
  } catch (error) {
    deps.dispose();
    throw error;
  }
}

function structureFingerprint(file, model, bytes, deps) {
  // Atlases follow first use in the authored dependency list, then in authored display order.
  const modelLabel = model.raw.config_file_path == null
    ? "exportjson:" + file.split("/").at(-1) : "exportjson";
  const labels = [modelLabel, ...deps.structureAtlases.map((_, index) => "atlas:" + index)];
  const modelBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const framed = rustCore().structure_model_digest_input("client.exportjson.v1", labels,
    [modelBytes, ...deps.structureAtlases]);
  return digest(framed);
}
