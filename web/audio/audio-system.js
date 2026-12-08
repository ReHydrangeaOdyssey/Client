import {rustCore} from "../shared/rust-core.js";
import {opfsDirectory,writeFile} from "../shared/io.js";
import {generation,guardedWrite} from "../data/offline-store.js";
import {reportError} from "../shared/error-log.js";

const WORKER_TIMEOUT=120000;
export class HcaWorker {
  constructor() {
    this.worker=new Worker(new URL("./hca-worker.js",import.meta.url),{type:"module"});this.pending=new Map();this.serial=0;
    this.worker.onmessage=event=>{const {id,ok,value,error,code}=event.data,request=this.pending.get(id);if(!request)return;clearTimeout(request.timer);this.pending.delete(id);ok?request.resolve(value):request.reject(Object.assign(new Error(error),{supportCode:code}));};
    this.worker.onerror=()=>this.workerFailure("HCA_WORKER_FAILED", "HCA worker failed");
    this.worker.onmessageerror=()=>this.workerFailure("HCA_WORKER_MESSAGE_INVALID", "Invalid HCA worker message");
  }
  workerFailure(code, message) {
    if(this.closed)return;
    const exception=new Error(message);
    reportError(code,{component:"hca_worker",operation:"decode",exception,occurrence:exception});
    this.close(exception);
  }
  request(type,fields={},transfer=[]) {
    if(this.closed)return Promise.reject(new Error("HCA worker closed"));
    const id=++this.serial;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.workerFailure("HCA_WORKER_TIMEOUT", "HCA worker timeout"),WORKER_TIMEOUT);
      this.pending.set(id,{resolve,reject,timer});this.worker.postMessage({id,type,...fields},transfer);
    });
  }
  close(error=new Error("Audio request cancelled")){if(this.closed)return;this.closed=true;this.worker.terminate();for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(error);}this.pending.clear();}
}
function cachePolicy(method,...args) {
  const result=JSON.parse(rustCore().audio_cache(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
async function keyCache() {
  try {const directory=await opfsDirectory(["cache","temp","decode"]);const file=await(await directory.getFileHandle("keys.json")).getFile();
    return cachePolicy("normalize",await file.text());
  }catch(error){if(error.name!=="NotFoundError")throw error;return cachePolicy("normalize","");}
}
async function saveKey(epoch,id,filename,hash,key,expected) {
  if(!navigator.locks)return;
  const saved=await guardedWrite(epoch,()=>navigator.locks.request("reorsg-hca-key-cache",async()=>{
    const value=cachePolicy("update",await keyCache(),id,filename,hash,key,expected);
    if(value===null)return;
    const directory=await opfsDirectory(["cache","temp","decode"],true);
    await writeFile(directory,"keys.json",new TextEncoder().encode(JSON.stringify(value)));
    return {ok:true};
  }));
  if(saved&&!saved.ok)throw new Error(saved.error);
}
export class AudioSystem {
  #core = new (rustCore().AudioMixerCore)();
  #policy(method, ...args) {
    const result=JSON.parse(this.#core.call(method,JSON.stringify(args)));
    if(!result.ok)throw new Error(result.error);
    return result.value;
  }
  constructor(onError=()=>{}) {
    this.context=null;this.onError=onError;this.playbacks=new Set();this.bgm=null;this.pendingBgm=null;
  }
  async prepare(data,assets) {
    const loaded=await assets.bytes(data.file);return this.prepareBytes(loaded.bytes,loaded.hash,data.file.split('/').at(-1));
  }
  async prepareBytes(bytes,hash,filename,codec="hca") {
    const epoch=await generation();
    const id=cachePolicy("id",filename,hash),cache=await keyCache();
    const cached=cachePolicy("select",cache,id,filename,hash);
    const worker=new HcaWorker();
    try {
      const copy=bytes.slice(0),info=await worker.request("open",{bytes:copy,cachedKey:cached,codec},[copy]);
      const first=await worker.request("pull");validatePcm(first.pcm,info.sampleRate);
      if(info.verifiedKey)await saveKey(epoch,id,filename,hash,info.verifiedKey);
      else if(cached)await saveKey(epoch,id,filename,hash,null,cached);
      return {hash,sampleRate:info.sampleRate,channels:info.channels,dispose(){ /* Immutable compressed bytes are released when all Scene/playback references are gone. */ },
        async open(){const session=new HcaWorker(),copy=bytes.slice(0);
          try{await session.request("open",{bytes:copy,cachedKey:info.verifiedKey,codec},[copy]);return session;}catch(error){session.close();throw error;}}};
    }catch(error){
      if(cached)await saveKey(epoch,id,filename,hash,null,cached);
      throw error;
    }finally{worker.close();}
  }
  unlock() {
    if(!this.context)this.context=new AudioContext();
    return this.context.resume().then(()=>{if(this.pendingBgm){const resource=this.pendingBgm;this.pendingBgm=null;this.#policy("clearPending");return this.play(resource,"bgm");}});
  }
  async setForeground(value) {
    if(!this.context)return;
    if(!value&&this.context.state==="running"){
      this.backgroundPaused=true;await this.context.suspend();
    }else if(value&&this.backgroundPaused){
      this.backgroundPaused=false;await this.context.resume();
    }
  }
  setVolume(kind,value){const volume=this.#policy("volume",kind,value);for(const p of this.playbacks)if(p.kind===kind)p.gain.gain.value=volume;}
  transition(nextBgm = null, silence = false) {
    for (const id of this.#policy("transition", nextBgm, silence))
      [...this.playbacks].find(playback => playback.id === id)?.stop();
    if (silence || (nextBgm !== null && this.pendingBgm?.hash !== nextBgm)) this.pendingBgm = null;
  }
  async play(resource,kind) {
    const decision=this.#policy("begin",kind,resource.hash,this.context?.state==="running");
    if(decision.duplicate)return {ok:true};
    if(decision.stop!==null&&decision.stop!==undefined)[...this.playbacks].find(p=>p.id===decision.stop)?.stop();
    if(kind==="bgm"){this.bgm=null;this.pendingBgm=decision.pending?resource:null;}
    if(decision.permission_pending)return {ok:false,error:"permission_pending"};
    if(decision.dropped)return {ok:true,dropped:true};
    const context=this.context;let gain;
    try{gain=context.createGain();gain.gain.value=decision.volume;gain.connect(context.destination);}
    catch(error){this.#policy("stop",decision.id);gain?.disconnect();throw error;}
    const playback={id:decision.id,kind,hash:resource.hash,gain,nodes:new Set(),stopped:false,worker:null,timer:null,clock:null,
      stop: () => this.#stopPlayback(playback, gain)};
    this.playbacks.add(playback);if(kind==="bgm")this.bgm=playback;
    try {
      playback.worker=await resource.open();if(playback.stopped||!this.#policy("current",playback.id,decision.epoch)){playback.stop();playback.worker.close();return {ok:false,error:"stale_audio"};}
      playback.clock=new (rustCore().AudioClock)(context.currentTime);let eof=false;
      const pump=async()=>{
        if(playback.stopped)return;
        try {
          if(context.state!=="running"){playback.timer=setTimeout(pump,50);return;}
          if(eof){if(!playback.nodes.size)playback.stop();else playback.timer=setTimeout(pump,50);return;}
          // Refill below 250 ms; each worker pull supplies at most ~500 ms plus one codec frame.
          if(playback.clock.refill(context.currentTime)){const part=await playback.worker.request("pull");if(playback.stopped)return;validatePcm(part.pcm,resource.sampleRate);
            if (part.pcm.length) schedulePcm(context, gain, playback, part.pcm, resource);
            if(part.eof){if(kind==="bgm")await playback.worker.request("reset");else eof=true;}}
          playback.timer=setTimeout(pump,25);
        }catch(error){if(!playback.stopped)this.onError(error.message,error.supportCode??"audio_output_failed");playback.stop();}
      };
      await pump();return playback.stopped?{ok:false,error:"audio_output_failed"}:{ok:true,playback};
    }catch(error){playback.stop();throw error;}
  }
  #stopPlayback(playback, gain) {
    if (playback.stopped) return;
    playback.stopped = true;
    this.#policy("stop", playback.id);
    playback.clock?.free();
    playback.clock = null;
    clearTimeout(playback.timer);
    playback.worker?.close();
    for (const node of playback.nodes) {
      node.onended = null;
      try { node.stop(); } catch {}
      node.disconnect();
    }
    gain.disconnect();
    this.playbacks.delete(playback);
    if (this.bgm === playback) this.bgm = null;
  }
  destroy(){if(!this.#core)return;this.pendingBgm=null;this.#policy("clearPending");for(const p of [...this.playbacks])p.stop();this.context?.close();this.#core.free();this.#core=null;}
}
function schedulePcm(context, gain, playback, samples, resource) {
  const pcm = new (rustCore().StereoPcm)(samples, resource.sampleRate);
  let buffer, length;
  try {
    length = pcm.frames();
    buffer = context.createBuffer(2, length, resource.sampleRate);
    for (let channel = 0; channel < 2; channel++) {
      buffer.getChannelData(channel).set(pcm.channel(channel));
    }
  } finally {
    pcm.free();
  }
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(gain);
  playback.nodes.add(node);
  node.onended = () => {
    playback.nodes.delete(node);
    node.disconnect();
  };
  const start = playback.clock.schedule(context.currentTime, length, resource.sampleRate);
  playback.startedAt = playback.clock.started();
  node.start(start);
}

function validatePcm(pcm,rate){if(!(pcm instanceof Float32Array)||typeof rate!=="number"||!rustCore().validate_audio_pcm(pcm,rate))throw new Error("Invalid worker PCM");}
