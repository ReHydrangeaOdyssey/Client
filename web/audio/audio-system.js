import {rustCore} from "../shared/rust-core.js";
import {opfsDirectory,writeFile} from "../shared/io.js";

const WORKER_TIMEOUT=120000;
export class HcaWorker {
  constructor() {
    this.worker=new Worker(new URL("./hca-worker.js",import.meta.url),{type:"module"});this.pending=new Map();this.serial=0;
    this.worker.onmessage=event=>{const {id,ok,value,error}=event.data,request=this.pending.get(id);if(!request)return;clearTimeout(request.timer);this.pending.delete(id);ok?request.resolve(value):request.reject(new Error(error));};
    this.worker.onerror=()=>this.close(new Error("HCA worker failed"));this.worker.onmessageerror=()=>this.close(new Error("Invalid HCA worker message"));
  }
  request(type,fields={},transfer=[]) {
    if(this.closed)return Promise.reject(new Error("HCA worker closed"));
    const id=++this.serial;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.close(new Error("HCA worker timeout")),WORKER_TIMEOUT);
      this.pending.set(id,{resolve,reject,timer});this.worker.postMessage({id,type,...fields},transfer);
    });
  }
  close(error=new Error("Audio request cancelled")){if(this.closed)return;this.closed=true;this.worker.terminate();for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(error);}this.pending.clear();}
}
function cacheId(filename,hash) {
  const bytes=new TextEncoder().encode(filename);let binary="";for(const byte of bytes)binary+=String.fromCharCode(byte);
  return btoa(binary).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,"")+"."+hash;
}
async function keyCache() {
  try {const directory=await opfsDirectory(["cache","temp","decode"]);const file=await(await directory.getFileHandle("keys.json")).getFile();
    const value=JSON.parse(await file.text());if(!value||value.schema_version!==1||!value.entries||typeof value.entries!=="object"||Array.isArray(value.entries))return {schema_version:1,entries:{}};return value;
  }catch(error){if(error.name!=="NotFoundError"&&!(error instanceof SyntaxError))throw error;return {schema_version:1,entries:{}};}
}
async function saveKey(id,filename,hash,key,expected) {
  if(!navigator.locks)return;
  await navigator.locks.request("reorsg-hca-key-cache",async()=>{
    const value=await keyCache();
    if(key)value.entries[id]={filename,sha256:hash,key_decimal:key};
    else {if(value.entries[id]?.key_decimal!==expected)return;delete value.entries[id];}
    const directory=await opfsDirectory(["cache","temp","decode"],true);
    await writeFile(directory,"keys.json",new TextEncoder().encode(JSON.stringify(value)));
  });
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
    const id=cacheId(filename,hash),cache=await keyCache(),entry=cache.entries[id];
    const cached=entry?.filename===filename&&entry?.sha256===hash&&/^(0|[1-9][0-9]*)$/.test(entry.key_decimal)?entry.key_decimal:"";
    const worker=new HcaWorker();
    try {
      const copy=bytes.slice(0),info=await worker.request("open",{bytes:copy,cachedKey:cached,codec},[copy]);
      const first=await worker.request("pull");validatePcm(first.pcm,info.sampleRate);
      if(info.verifiedKey)await saveKey(id,filename,hash,info.verifiedKey);
      else if(cached)await saveKey(id,filename,hash,null,cached);
      return {hash,sampleRate:info.sampleRate,channels:info.channels,dispose(){ /* Immutable compressed bytes are released when all Scene/playback references are gone. */ },
        async open(){const session=new HcaWorker(),copy=bytes.slice(0);
          try{await session.request("open",{bytes:copy,cachedKey:info.verifiedKey,codec},[copy]);return session;}catch(error){session.close();throw error;}}};
    }catch(error){
      if(cached)await saveKey(id,filename,hash,null,cached);
      throw error;
    }finally{worker.close();}
  }
  unlock() {
    if(!this.context)this.context=new AudioContext();
    return this.context.resume().then(()=>{if(this.pendingBgm){const resource=this.pendingBgm;this.pendingBgm=null;this.#policy("clearPending");return this.play(resource,"bgm");}});
  }
  setVolume(kind,value){const volume=this.#policy("volume",kind,value);for(const p of this.playbacks)if(p.kind===kind)p.gain.gain.value=volume;}
  transition(){for(const id of this.#policy("transition")) [...this.playbacks].find(p=>p.id===id)?.stop();}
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
      stop:()=>{if(playback.stopped)return;playback.stopped=true;this.#policy("stop",playback.id);playback.clock?.free();playback.clock=null;clearTimeout(playback.timer);playback.worker?.close();for(const node of playback.nodes){node.onended=null;try{node.stop();}catch{}node.disconnect();}gain.disconnect();this.playbacks.delete(playback);if(this.bgm===playback)this.bgm=null;}};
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
            if(part.pcm.length){const pcm=new (rustCore().StereoPcm)(part.pcm,resource.sampleRate);let buffer,length;
              try{length=pcm.frames();buffer=context.createBuffer(2,length,resource.sampleRate);for(let channel=0;channel<2;channel++)buffer.getChannelData(channel).set(pcm.channel(channel));}finally{pcm.free();}
              const node=context.createBufferSource();node.buffer=buffer;node.connect(gain);playback.nodes.add(node);node.onended=()=>{playback.nodes.delete(node);node.disconnect();};
              const start=playback.clock.schedule(context.currentTime,length,resource.sampleRate);playback.startedAt=playback.clock.started();node.start(start);}
            if(part.eof){if(kind==="bgm")await playback.worker.request("reset");else eof=true;}}
          playback.timer=setTimeout(pump,25);
        }catch(error){if(!playback.stopped)this.onError(error.message);playback.stop();}
      };
      await pump();return playback.stopped?{ok:false,error:"audio_output_failed"}:{ok:true,playback};
    }catch(error){playback.stop();throw error;}
  }
  destroy(){this.pendingBgm=null;this.#policy("clearPending");for(const p of [...this.playbacks])p.stop();this.context?.close();}
}
function validatePcm(pcm,rate){if(!(pcm instanceof Float32Array)||typeof rate!=="number"||!rustCore().validate_audio_pcm(pcm,rate))throw new Error("Invalid worker PCM");}
