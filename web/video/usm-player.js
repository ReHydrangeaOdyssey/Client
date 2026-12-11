import {playbackPolicy} from "./playback-policy.js";
import {digest} from "../shared/io.js";
import {reportError} from "../shared/error-log.js";
import {rustCore} from "../shared/rust-core.js";

const PREPARATION_TIMEOUT_MS = 120000;

export class UsmPlayer {
  #frameQueue = null;
  constructor(audio,{onFrame,onError=()=>{},onStatus=()=>{}}) {this.audio=audio;this.onFrame=onFrame;this.onError=onError;this.onStatus=onStatus;this.epoch=0;this.frames=[];}
  async prepare(blob,{keyHex,trustedKeys}={}) {
    this.stop();
    const epoch = this.epoch;
    const info = await this.#openWorker(epoch, blob, keyHex, trustedKeys);
    if(epoch!==this.epoch)throw new Error("USM request cancelled");
    this.audioResource=null;this.audioStatus="absent";
    if(info.audio) {
      try {
        const codec=playbackPolicy("audioCodec",info.audio.codec);
        const bytes=await info.audio.blob.arrayBuffer();
        this.audioResource=await this.audio.prepareBytes(bytes,await digest(bytes),"usm-audio",codec);try{playbackPolicy("audioMetadata",this.audioResource.sampleRate,this.audioResource.channels,info.audio.sampleRate,info.audio.channels);}catch(error){
          this.audioResource.dispose();this.audioResource=null;throw error;
        }
        this.audioStatus="ready";
      }catch(error){
        if(epoch===this.epoch)reportError("USM_AUDIO_PREPARATION_FAILED", {
          component:"usm_player",operation:"prepare_audio",exception:error,occurrence:error,
        });
        this.audioStatus="failed";this.onStatus({audio:"failed",reason:error.message});
      }
    }
    if(epoch!==this.epoch){this.audioResource?.dispose();throw new Error("USM request cancelled");}
    this.onStatus({audio:this.audioStatus,ignored:info.ignored});return info;
  }
  #openWorker(epoch, blob, keyHex, trustedKeys) {
    this.worker = new Worker(new URL("./usm-worker.js", import.meta.url), {type: "module"});
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("USM preparation timeout"));
        this.stop();
      }, PREPARATION_TIMEOUT_MS);
      this.pending = {reject, timer};
      this.worker.onmessage = event => {
        const message = event.data;
        if (epoch !== this.epoch) {
          message.frame?.close();
          return;
        }
        if (message.id === 1) {
          clearTimeout(timer);
          this.pending = null;
          if (message.ok) resolve(message.value);
          else reject(new Error(message.error));
        } else if (message.type === "frame") {
          this.#enqueueFrame(message.frame);
        } else if (message.type === "end") {
          this.ended = true;
        } else if (message.type === "error") {
          this.fail(message.error);
        }
      };
      this.worker.onerror = () => {
        reject(new Error("USM worker failed"));
        this.fail("USM worker failed");
      };
      this.worker.onmessageerror = () => this.fail("Invalid USM worker message");
      this.worker.postMessage({id: 1, type: "open", blob, keyHex, trustedKeys});
    });
  }
  #enqueueFrame(frame) {
    try {
      this.#frameQueue ??= new (rustCore().VideoFrameQueueCore)();
      const index = this.#frameQueue.enqueue(JSON.stringify(frame.timestamp) ?? "null");
      this.frames.splice(index, 0, frame);
    } catch (error) {
      frame.close();
      this.fail(error.message);
    }
  }
  async play() {
    if(!this.worker)throw new Error("USM not prepared");const epoch=this.epoch;
    let clock=()=>performance.now()/1000;
    if(this.audioResource){
      try {await this.audio.unlock();const playback=await this.audio.play(this.audioResource,"video");
        if(playback.ok){this.audioPlayback=playback.playback;clock=()=>this.audio.context.currentTime;this.audioStatus="playing";}
        else throw new Error(playback.error);
      }catch(error){this.audioStatus="failed";this.onStatus({audio:"failed",reason:error.message});}
    }
    if(epoch!==this.epoch){this.audioPlayback?.stop();return;}
    const origin = this.audioPlayback?.startedAt ?? clock();
    this.worker.postMessage({type: "start"});
    this.#startFrameLoop(epoch, origin, clock);
  }
  #startFrameLoop(epoch, origin, clock) {
    const tick = () => {
      if (epoch !== this.epoch) return;
      const now = clock();
      const time = this.frames.length ? JSON.stringify([now, origin]) : null;
      while (this.frames.length && this.#frameQueue.pop_ready(time)) {
        const frame = this.frames.shift();
        try {
          this.onFrame(frame);
        } catch (error) {
          this.fail(error.message);
          return;
        } finally {
          frame.close();
        }
        this.worker?.postMessage({type: "consumed"});
      }
      if (this.ended && !this.frames.length) {
        this.onStatus({video: "ended", audio: this.audioStatus});
        return;
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
  fail(message){this.stop();this.onError(message);}
  stop() {
    this.epoch++;
    cancelAnimationFrame(this.raf);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error("USM request cancelled"));
      this.pending = null;
    }
    this.worker?.terminate();
    this.worker = null;
    for (const frame of this.frames) frame.close();
    this.frames = [];
    this.#frameQueue?.free();
    this.#frameQueue = null;
    this.ended = false;
    this.audioPlayback?.stop();
    this.audioPlayback = null;
    this.audioResource?.dispose();
    this.audioResource = null;
  }
}
