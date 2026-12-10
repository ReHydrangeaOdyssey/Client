import {decodeAnimation} from "../graphics/animation-assets.js";
import {decodePlistSprite} from "../graphics/plist-sprite.js";
import {assetPathKeys, assetPolicy, digest, fail, ok, opfsDirectory} from "../shared/io.js";
import {requireSettledAssetOperations} from "../data/storage/asset-operation-guard.js";
import {assetHash} from "../data/storage/asset-blob.js";
import {verifyStoredAsset} from "../data/storage/asset-verification.js";
import {selectedClientBuild} from "../data/client-build/client-build-storage.js";

import {rustCore} from "../shared/rust-core.js";
const EXTENSIONS=["png","jpg","hca","usm","plist","exportjson"];
function extensionOf(name) { return name.split(".").at(-1).toLowerCase(); }
const ACTIVE_DICTIONARY = ["assets", "dict", "active.json"];
// Increment the contract for a use when its accepted inputs or decoding rules change.
const PARSER_CONTRACT = Object.freeze({scene_image:1, scene_animation:1, sprite_atlas:1, bgm:1, se:1, voice:1, usm:1});
const canonicalPathIndexes = new WeakMap();
function pathKey(path) {
  const result = assetPolicy("assetPathKey", path);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function safeAsset(path) { return typeof path === "string" && rustCore().safe_scene_asset(path); }
async function dictionaryText(file, expected) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok || file.size > limit.value) throw new Error("AssetDictionary exceeds the JSON size limit");
  if (expected?.size_bytes !== undefined && file.size !== expected.size_bytes) throw new Error("AssetDictionary size mismatch");
  const bytes = await file.arrayBuffer();
  if (expected && await digest(bytes) !== expected.sha256) throw new Error("AssetDictionary SHA-256 mismatch");
  return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
}
function dictionaryMetadata(text) {
  const result = assetPolicy("dictionaryGeneration", text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function dictionaryPaths(data, extension) {
  const result = assetPolicy("dictionary", data, extension);
  if (!result.ok) throw new Error(result.error);
  return new Set(result.value);
}
export class SceneAssets {
  #dictionaryEpoch = 0;
  #dictionaryGenerationId = null;
  #dictionaryPreparation = null;
  #publishedDictionaryPaths = new Map();
  #activationCandidate = false;
  #readBuildAsset;
  #admissionAssets = new WeakMap();
  #assetReads = new WeakMap();
  #localChangeRevision = 0;
  #validation = new Map();
  #contentHashes = new Map();
  assetEvents = new EventTarget();
  constructor({spriteDecoder,animationDecoder,audioDecoder,onUnavailableAsset,readBuildAsset,localAssetSource=false}={}) {
    this.spriteDecoder=spriteDecoder??decodePlistSprite;this.animationDecoder=animationDecoder??decodeAnimation;this.audioDecoder=audioDecoder;
    this.dictionaries=new Map();
    this.localAssetSource=localAssetSource;
    this.onUnavailableAsset=onUnavailableAsset;
    this.#readBuildAsset = readBuildAsset;
  }
  get dictionaryGenerationId() {
    return this.#dictionaryGenerationId;
  }
  publishedDictionaryPaths() {
    return this.#publishedDictionaryPaths.entries();
  }
  async readFile(parts) {
    if(this.localAssetSource) {
      if(parts[0]!=="assets"||!rustCore().local_asset_path(parts.slice(1).join('/')))
        throw new Error("Invalid local asset path");
      const path="./__local_assets/"+parts.slice(1).map(encodeURIComponent).join('/');
      const response=await fetch(path,{cache:"no-store"});
      if(!response.ok) {
        const error=new Error("サブモジュール素材を取得できません: "+parts.join('/')+" (HTTP "+response.status+")");
        error.name=response.status===404?"NotFoundError":"AssetFetchError";throw error;
      }
      return response.blob();
    }
    const directory=await opfsDirectory(parts.slice(0,-1));
    return (await directory.getFileHandle(parts.at(-1))).getFile();
  }
  async #readDictionary(extension, optional = false, active = null) {
    const key = extension.toLowerCase();
    const path = ["assets", "dict"];
    if (active) path.push("generations", String(active.generation_id));
    path.push(key, "assets_dict.json");
    let dictionary;
    try {dictionary=await this.readFile(path);}
    catch(error){
      if(error.name==="NotFoundError"){
        if(optional)return null;
        const message = this.localAssetSource
          ? "素材辞書が見つかりません: Client/" + path.join("/")
          : "素材辞書がブラウザー内の保存領域（OPFS）にありません: " + path.join("/");
        throw Object.assign(new Error(message, {cause: error}), {supportCode: "ASSET_DICTIONARY_MISSING"});
      }
      throw Object.assign(new Error("素材辞書を読み込めません: " + path.join("/"), {cause: error}),
        {supportCode: "ASSET_DICTIONARY_READ_FAILED"});
    }
    try {
      const text = await dictionaryText(dictionary, active?.files[key]);
      const result = assetPolicy(key === "exportjson" ? "exportJsonDictionaryText" : "dictionaryText", text, extension);
      if (!result.ok) throw new Error(result.error);
      return {paths:new Set(key === "exportjson" ? result.value.paths : result.value),
        effects:key === "exportjson" ? new Map(Object.entries(result.value.effects)) : null,
        voiceText:key === "hca" ? text : null};
    }
    catch(error){
      throw Object.assign(new Error("素材辞書の内容が不正です: " + path.join("/") + "（" + error.message + "）",
        {cause: error}), {supportCode: "ASSET_DICTIONARY_INVALID"});
    }
  }
  async paths(extension, optional = false) {
    extension = extension.toLowerCase();
    if (!this.localAssetSource) {
      try {
        if (!this.dictionaries.has(extension)) await this.prepareDictionaries();
      } catch (error) {
        if (optional && error.name === "NotFoundError") return new Set();
        throw error;
      }
      const dictionary = this.dictionaries.get(extension);
      if (!dictionary) throw new Error("素材辞書の読込中に保存状態が変更されました。");
      return dictionary.paths;
    }
    if (!this.dictionaries.has(extension)) {
      const epoch = this.#dictionaryEpoch;
      const dictionary = await this.#readDictionary(extension, optional);
      if (epoch !== this.#dictionaryEpoch) throw new Error("素材辞書の読込中に保存状態が変更されました。");
      if (!dictionary) return new Set();
      if (!this.dictionaries.has(extension)) this.dictionaries.set(extension, dictionary);
    }
    return this.dictionaries.get(extension).paths;
  }
  prepareDictionaries() {
    if (this.#dictionaryPreparation) return this.#dictionaryPreparation;
    const preparation = this.#prepareDictionarySnapshot().finally(() => {
      if (this.#dictionaryPreparation === preparation) this.#dictionaryPreparation = null;
    });
    this.#dictionaryPreparation = preparation;
    return preparation;
  }
  async #readActiveDictionary() {
    const build = !this.localAssetSource && selectedClientBuild();
    if (build) return dictionaryMetadata(JSON.stringify(build.dictionary));
    let file;
    try {
      file = await this.readFile(ACTIVE_DICTIONARY);
    } catch (error) {
      const failure = new Error("OPFS の素材辞書の有効世代を読み込めません: " + ACTIVE_DICTIONARY.join("/") + "（" + error.message + "）", {cause: error});
      failure.name = error.name;
      failure.supportCode = error.name === "NotFoundError" ? "ASSET_DICTIONARY_MISSING" : "ASSET_DICTIONARY_READ_FAILED";
      throw failure;
    }
    try {
      return dictionaryMetadata(await dictionaryText(file));
    } catch (error) {
      throw Object.assign(new Error("素材辞書の保存情報が不正です: " + error.message, {cause: error}),
        {supportCode: "ASSET_DICTIONARY_INVALID"});
    }
  }
  async forDictionaryGeneration(record) {
    const candidate = new SceneAssets({
      spriteDecoder: this.spriteDecoder,
      animationDecoder: this.animationDecoder,
      audioDecoder: this.audioDecoder,
      onUnavailableAsset: this.onUnavailableAsset,
      readBuildAsset: this.#readBuildAsset,
    });
    candidate.#activationCandidate = true;
    await candidate.#prepareDictionarySnapshot(dictionaryMetadata(JSON.stringify(record)));
    return candidate;
  }
  // Import preview already holds the asset writer lock.
  async forLockedDictionary() {
    return this.forDictionaryGeneration(await this.#readActiveDictionary());
  }
  async importDictionary(extension) {
    extension = extension.toLowerCase();
    if (this.localAssetSource)
      throw new Error("素材取り込みに使用できない拡張子です: " + extension);
    if (!EXTENSIONS.includes(extension))
      throw Object.assign(new Error("素材取り込みに使用できない拡張子です: " + extension),
        {supportCode: "ASSET_IMPORT_FORMAT_UNSUPPORTED"});
    let active;
    try {
      active = await this.#readActiveDictionary();
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
    const key = extension.toLowerCase();
    const file = await this.readFile([
      "assets", "dict", "generations", String(active.generation_id), key, "assets_dict.json",
    ]);
    return {generationId: active.generation_id, text: await dictionaryText(file, active.files[key])};
  }
  async assetImportDictionaryGeneration() {
    try {
      return (await this.#readActiveDictionary()).generation_id;
    } catch (error) {
      if (error.name === "NotFoundError") return null;
      throw error;
    }
  }
  async #prepareDictionarySnapshot(candidate = null) {
    const epoch = this.#dictionaryEpoch;
    const active = candidate ?? (this.localAssetSource ? null : await this.#readActiveDictionary());
    const publishedPaths = active?.dictionary_version !== undefined
      ? await this.#verifyPublishedDictionary(active) : new Map();
    const dictionaries = new Map();
    for (const extension of EXTENSIONS) {
      dictionaries.set(extension, await this.#readDictionary(extension, false, active));
    }
    if (epoch !== this.#dictionaryEpoch) throw new Error("素材辞書の読込中に保存状態が変更されました。");
    this.#dictionaryEpoch++;
    this.dictionaries = dictionaries;
    this.#publishedDictionaryPaths = publishedPaths;
    this.#dictionaryGenerationId = active?.generation_id ?? 0;
  }
  async #verifyPublishedDictionary(active) {
    const root = ["assets", "dict", "generations", String(active.generation_id)];
    const paths = new Map();
    let path = [...root, "asset_dictionary_manifest.json"];
    try {
      const text = await dictionaryText(await this.readFile(path), {sha256:active.manifest_sha256});
      const checked = assetPolicy("storedDictionaryManifest", text, active);
      if (!checked.ok) throw new Error(checked.error);
      for (const file of checked.value) {
        const parts = file.path.split("/");
        path = [...root, ...parts];
        const content = await dictionaryText(await this.readFile(path), file);
        const dictionary = assetPolicy("dictionaryReleaseText", content, parts[0]);
        if (!dictionary.ok) throw new Error(dictionary.error);
        const keys = assetPathKeys(dictionary.value);
        for (const [index, destination] of dictionary.value.entries()) {
          const key = keys[index];
          if (key === null || paths.has(key)) throw new Error("invalid_or_duplicate_dictionary_path");
          paths.set(key, destination);
        }
      }
      return paths;
    } catch (error) {
      const code = error.name === "NotFoundError" ? "ASSET_DICTIONARY_MISSING" : "ASSET_DICTIONARY_INVALID";
      const assetPath = path.join("/");
      throw Object.assign(new Error("配布辞書を検証できません: " + assetPath + "（" + error.message + "）",
        {cause:error}), {supportCode:code, assetPath});
    }
  }
  invalidateDictionaries({generation = this.dictionaryGenerationId, reason = "dictionary_invalidated"} = {}) {
    const previousGeneration = this.dictionaryGenerationId;
    this.#dictionaryEpoch++;
    this.#dictionaryGenerationId = null;
    this.#dictionaryPreparation = null;
    this.dictionaries.clear();
    this.#publishedDictionaryPaths.clear();
    this.#invalidateRuntimeAssets(previousGeneration, generation, reason);
  }
  invalidateRuntimeAssets(reason) {
    const generation = this.dictionaryGenerationId;
    this.#invalidateRuntimeAssets(generation, generation, reason);
  }
  #invalidateRuntimeAssets(previousGeneration, generation, reason) {
    const tracked = [...this.#contentHashes];
    const revision = ++this.#localChangeRevision;
    this.#validation.clear();
    this.#contentHashes.clear();
    for (const [path, {hash}] of tracked)
      this.#notifyInvalidation(path, hash, hash, previousGeneration, generation, reason, revision);
  }
  #notifyInvalidation(path, oldHash, newHash, oldGeneration, newGeneration, reason, revision) {
    const event = new Event("asset_invalidated");
    event.detail = Object.freeze({path, old_hash:oldHash, new_hash:newHash,
      old_generation:oldGeneration, new_generation:newGeneration, reason, local_change_revision:revision});
    this.assetEvents.dispatchEvent(event);
  }
  #invalidateAssetContent(path, nextHash, reason) {
    const previousHash = this.#contentHashes.get(path)?.hash;
    if (previousHash === undefined || previousHash === nextHash) return;
    for (const [key, entry] of this.#validation) {
      if (entry.path === path) this.#validation.delete(key);
    }
    if (nextHash === null) this.#contentHashes.delete(path);
    else this.#contentHashes.set(path, {hash:nextHash});
    const generation = this.dictionaryGenerationId;
    this.#notifyInvalidation(path, previousHash, nextHash, generation, generation, reason, ++this.#localChangeRevision);
  }
  trackAdmissionAssets(signal) {
    const files = new Map();
    const assetChecks = new Set();
    const uses = new Map();
    const revision = this.#localChangeRevision;
    const active = () => !signal.aborted && revision === this.#localChangeRevision && !tracked.changed && !tracked.closed;
    const usesCurrent = () => [...uses].every(([key, use]) => this.#validation.get(key)?.state === "usable" &&
      use.generation === this.dictionaryGenerationId && this.#contentHashes.get(use.path) === use.content);
    const failChanged = () => ({...fail("準備済みのクエスト素材が変更されました。"),
      code:"QUEST_ADMISSION_ASSETS_CHANGED"});
    const tracked = {files, uses, changed:false, closed:false, writerHeld:false};
    this.#admissionAssets.set(signal, tracked);
    const verifyLocked = async () => {
      if (!active() || !usesCurrent()) return failChanged();
      for (const [path, expectedHash] of files) {
        let actualHash;
        try {
          const blob = await this.#readPhysicalAsset("./assets/" + path, path);
          actualHash = await assetHash(blob, signal);
        } catch (error) {
          if (error.name !== "NotFoundError" && error.cause?.name !== "NotFoundError" && !signal.aborted)
            throw error;
        }
        if (!active() || actualHash !== expectedHash) {
          tracked.changed = true;
          return failChanged();
        }
      }
      for (const check of assetChecks) {
        if (!active()) return failChanged();
        const verified = await check();
        if (!verified.ok) {
          tracked.changed = true;
          return verified;
        }
      }
      return active() && usesCurrent() ? ok(null) : failChanged();
    };
    return {
      active:() => active() && usesCurrent(), verifyLocked,
      registerAssetCheck:check => assetChecks.add(check),
      verify:() => navigator.locks.request("asset-storage-io", {mode:"shared", signal}, verifyLocked),
      commitWithin:commit => navigator.locks.request("asset-storage-io", {mode:"shared", signal}, async () => {
        const verified = await verifyLocked();
        return verified.ok ? commit() : verified;
      }),
      // Retry validation runs inside the storage writer's exclusive lock.
      async withAssetWriter(work) {
        tracked.writerHeld = true;
        try { return await work(); }
        finally { tracked.writerHeld = false; }
      },
      close:() => {
        tracked.closed = true;
        this.#admissionAssets.delete(signal);
        files.clear();
        uses.clear();
        assetChecks.clear();
      },
    };
  }
  async file(file, {signal} = {}) {
    return (await this.#resolveFile(file, signal)).blob;
  }
  trackAssetReads(parentSignal) {
    const controller = new AbortController();
    const {signal} = controller;
    const paths = new Set();
    const abort = () => controller.abort(parentSignal?.reason);
    const finish = () => parentSignal?.removeEventListener("abort", abort);
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener("abort", abort, {once:true});
    this.#assetReads.set(signal, paths);
    const admission = this.#admissionAssets.get(parentSignal);
    if (admission) this.#admissionAssets.set(signal, admission);
    return {signal, paths, finish, cancel() { abort(); finish(); }};
  }
  async #resolveFile(file, signal) {
    signal?.throwIfAborted();
    if (this.localAssetSource || this.#activationCandidate || this.#admissionAssets.get(signal)?.writerHeld)
      return this.#readSceneAsset(file, signal);
    if (!navigator.locks) throw new Error("排他保存に対応したブラウザーが必要です。");
    const options = {mode:"shared"};
    if (signal) options.signal = signal;
    return navigator.locks.request("asset-storage-io", options, () => this.#readSceneAsset(file, signal));
  }
  async #readSceneAsset(file, signal) {
    signal?.throwIfAborted();
    if(typeof file!=="string"||!file.startsWith("./assets/")||!safeAsset(file.slice(9)))throw new Error("Unsafe Scene asset path");
    const requested=file.slice(9), extension=extensionOf(requested);
    if(!EXTENSIONS.includes(extension))throw new Error("Unsupported asset extension: "+extension);
    const path = await this.canonicalAssetPath(requested, extension);
    if(!path)throw new Error("Asset path is not allowed by dictionary: "+file);
    this.#assetReads.get(signal)?.add("./assets/" + path);
    if (!this.localAssetSource && !this.#activationCandidate)
      await requireSettledAssetOperations("./assets/" + path);
    signal?.throwIfAborted();
    try {
      if (this.#readBuildAsset) {
        const asset = await this.#readBuildAsset("assets/" + path);
        signal?.throwIfAborted();
        if (!asset.blob.size) throw new Error("Empty asset: " + file);
        return {...asset, path};
      }
      const blob = await this.#readPhysicalAsset(file, path);
      signal?.throwIfAborted();
      let hash = this.localAssetSource ? null : await verifyStoredAsset("./assets/" + path, blob, signal);
      const tracked = this.#admissionAssets.get(signal);
      if (tracked && !tracked.closed) {
        hash ??= await assetHash(blob, signal);
        if (tracked.files.has(path) && tracked.files.get(path) !== hash) {
          tracked.changed = true;
          throw new Error("クエスト素材の内容が準備中に変わりました: " + file);
        }
        tracked.files.set(path, hash);
      }
      return {blob, hash, path};
    } catch (error) {
      if (!signal?.aborted && (error?.name === "NotFoundError" || error?.cause?.name === "NotFoundError"))
        this.#invalidateAssetContent("./assets/" + path, null, "content_missing");
      if (!signal?.aborted) this.onUnavailableAsset?.(pathKey(path));
      throw error;
    }
  }
  async canonicalAssetPath(requested, extension, optional = false) {
    const paths = await this.paths(extension, optional);
    let index = canonicalPathIndexes.get(paths);
    if (!index) {
      index = new Map([...paths].map(path => [pathKey(path), path]));
      canonicalPathIndexes.set(paths, index);
    }
    return index.get(pathKey(requested));
  }
  async #readPhysicalAsset(file, path) {
    let blob;
    try{blob=await this.readFile(["assets",...path.split('/')]);}
    catch(error){
      if(this.localAssetSource)throw error;
      if(error.name==="NotFoundError") {
        const assetPath = "./assets/" + path;
        throw Object.assign(new Error("端末に保存された素材が見つかりません: " + assetPath, {cause:error}),
          {supportCode:"ASSET_LOCAL_MISSING", assetPath});
      }
      throw new Error("素材を読み込めません: "+file+"（"+error.name+": "+error.message+"）");
    }
    if(!blob.size)throw new Error("Empty asset: "+file);
    return blob;
  }
  async bytes(file, {signal} = {}) {
    const {blob, hash, path} = await this.#resolveFile(file, signal);
    signal?.throwIfAborted();
    const bytes = await blob.arrayBuffer();
    signal?.throwIfAborted();
    const contentHash = hash ?? await digest(bytes);
    signal?.throwIfAborted();
    return {bytes, hash:contentHash, path, extension:extensionOf(file)};
  }
  #runtimeKey(path, hash, useKind) {
    return Object.freeze([path, hash, this.dictionaryGenerationId, useKind, PARSER_CONTRACT[useKind]]);
  }
  useValidation(path, hash, useKind) {
    const entry = this.#validation.get(JSON.stringify(this.#runtimeKey(path, hash, useKind)));
    return entry ? {...entry} : {state:"not_checked", local_change_revision:this.#localChangeRevision};
  }
  async decodeForUse(file, useKind, signal, decode, dispose) {
    return this.#validateUse(useKind, signal, () => this.bytes(file, {signal}), decode, dispose);
  }
  async decodeVideo(file, signal, prepare, stop) {
    return this.#validateUse("usm", signal, async () => {
      const {blob, hash, path} = await this.#resolveFile(file, signal);
      return {blob, path, hash:hash ?? await assetHash(blob, signal)};
    }, ({blob}) => prepare(blob), stop);
  }
  async #validateUse(useKind, signal, read, decode, dispose) {
    const parserContract = PARSER_CONTRACT[useKind];
    if (!Number.isInteger(parserContract)) throw new Error("Unknown asset use: " + useKind);
    const revision = this.#localChangeRevision;
    const loaded = await read();
    const current = expected => !signal?.aborted && expected === this.#localChangeRevision;
    if (!current(revision)) throw signal?.reason ?? new Error("素材の検証要求が失効しました。");
    const path = "./assets/" + loaded.path;
    this.#invalidateAssetContent(path, loaded.hash, "content_changed");
    const content = this.#contentHashes.get(path) ?? {hash:loaded.hash};
    this.#contentHashes.set(path, content);
    const startedAt = this.#localChangeRevision;
    const generation = this.dictionaryGenerationId;
    const runtimeKey = this.#runtimeKey(path, loaded.hash, useKind);
    const key = JSON.stringify(runtimeKey);
    const pending = {path, runtime_key:runtimeKey, state:"checking", local_change_revision:startedAt};
    this.#validation.set(key, pending);
    const finish = (state, error) => {
      if (current(startedAt) && this.#validation.get(key) === pending)
        this.#validation.set(key, {...pending, state, ...(error && {error})});
    };
    try {
      const resource = await decode({...loaded, assetPath:path, isCurrentAsset:() =>
        generation === this.dictionaryGenerationId && this.#contentHashes.get(path) === content});
      if (!current(startedAt)) {
        dispose(resource);
        throw signal?.reason ?? new Error("素材の検証要求が失効しました。");
      }
      finish("usable");
      const admission = this.#admissionAssets.get(signal);
      if (admission && !admission.closed) admission.uses.set(key, {path, generation, content});
      return resource;
    } catch (error) {
      finish("unavailable", error?.detailCode ?? error?.supportCode ?? error?.name ?? "decode_failed");
      if (this.#validation.get(key) === pending) this.#validation.delete(key);
      throw error;
    }
  }
  async image(data, {signal} = {}) {
    signal?.throwIfAborted();
    if(data.source) {
      if(data.file!==undefined||data.uv!==undefined)throw new Error("Mixed file and plist source");
      if(!this.spriteDecoder)throw new Error("unsupported_format: plist sprite decoder is not connected");
      return this.spriteDecoder(data.source,this,signal);
    }
    return this.decodeForUse(data.file, "scene_image", signal, ({bytes, extension}) => {
      let mime;
      try { mime = rustCore().image_mime(extension, new Uint8Array(bytes)); }
      catch (error) { throw new Error(String(error) + ": " + data.file); }
      return createImageBitmap(new Blob([bytes], {type:mime}), {premultiplyAlpha:"none", imageOrientation:"none"});
    }, image => image.close());
  }
  async animation(data) {
    if(!this.animationDecoder)throw new Error("unsupported_format: ExportJson decoder is not connected");
    return this.animationDecoder(data,this);
  }
  async attackEffect(name, {signal} = {}) {
    signal?.throwIfAborted();
    await this.paths("exportjson");
    signal?.throwIfAborted();
    const paths = this.dictionaries.get("exportjson")?.effects.get(name);
    if (!paths?.length) return null;
    if (paths.length !== 1) throw new Error("攻撃エフェクトの配布先を一意に解決できません: " + name);
    return this.animation({file:"./assets/" + paths[0], key:"action", signal});
  }
  async audio(data) {
    if(!this.audioDecoder)throw new Error("unsupported_format: HCA decoder is not connected");
    return this.audioDecoder(data,this);
  }
  async voice(reference, {persistKey, signal} = {}) {
    signal?.throwIfAborted();
    await this.paths("hca");
    const resolved=assetPolicy("voiceReferenceText",this.dictionaries.get("hca").voiceText,reference);
    if (!resolved.ok) throw Object.assign(new Error(resolved.error), {
      supportCode:resolved.error === "Voice reference is missing" ? "VOICE_REFERENCE_MISSING" : "VOICE_DICTIONARY_INVALID",
    });
    let failure;
    for(const file of resolved.value){
      signal?.throwIfAborted();
      try{return await this.audio({file,persistKey,signal,useKind:"voice"});}catch(error){
        signal?.throwIfAborted();failure=error;
      }
    }
    throw failure??new Error("Voice resource unavailable");
  }
  async soundEffect(reference) {
    await this.paths("hca");
    const resolved=assetPolicy("effectReferenceText",this.dictionaries.get("hca").voiceText,reference);
    if(!resolved.ok)throw new Error(resolved.error);
    for(const file of resolved.value){
      try{return await this.audio({file,useKind:"se"});}catch(error){
        if(error.name!=="NotFoundError"&&error.cause?.name!=="NotFoundError")throw error;
      }
    }
    return null;
  }
}
