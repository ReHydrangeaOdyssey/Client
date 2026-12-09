import {rustCore} from "../shared/rust-core.js";
import {prepareDecodedAudio, validatePcm} from "./decoded-audio.js";

export {HcaWorker} from "./decode-worker-client.js";

const REFILL_POLL_MS = 25;
const IDLE_POLL_MS = 50;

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
  async prepareBytes(bytes, hash, filename, codec = "hca") {
    return prepareDecodedAudio(bytes, hash, filename, codec);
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
  setVolumePercent(kind, percent) {
    const volume = this.#policy("volumePercent", kind, percent);
    for (const playback of this.playbacks) if (playback.kind === kind) playback.gain.gain.value = volume;
  }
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
      playback.clock = new (rustCore().AudioClock)(context.currentTime);
      await this.#pumpPlayback(context, gain, playback, resource, kind);
      return playback.stopped ? {ok: false, error: "audio_output_failed"} : {ok: true, playback};
    }catch(error){playback.stop();throw error;}
  }
  #pumpPlayback(context, gain, playback, resource, kind) {
    let eof = false;
    const pump = async () => {
      if (playback.stopped) return;
      try {
        if (context.state !== "running") {
          playback.timer = setTimeout(pump, IDLE_POLL_MS);
          return;
        }
        if (eof) {
          if (!playback.nodes.size) playback.stop();
          else playback.timer = setTimeout(pump, IDLE_POLL_MS);
          return;
        }
        // Refill below 250 ms; each worker pull supplies at most ~500 ms plus one codec frame.
        if (playback.clock.refill(context.currentTime)) {
          const part = await playback.worker.request("pull");
          if (playback.stopped) return;
          validatePcm(part.pcm, resource.sampleRate);
          if (part.pcm.length) schedulePcm(context, gain, playback, part.pcm, resource);
          if (part.eof) {
            if (kind === "bgm") await playback.worker.request("reset");
            else eof = true;
          }
        }
        playback.timer = setTimeout(pump, REFILL_POLL_MS);
      } catch (error) {
        if (!playback.stopped) this.onError(error.message, error.supportCode ?? "audio_output_failed");
        playback.stop();
      }
    };
    return pump();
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
