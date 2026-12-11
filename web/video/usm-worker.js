import {playbackPolicy} from "./playback-policy.js";
import {demuxUsm} from "./usm-demux.js";
import {inspectVideoPacket} from "./usm-video-codec.js";
import * as wasm from "../pkg/reorsg_client.js";
import {setRustCore} from "../shared/rust-core.js";

const DECODE_QUEUE_TARGET = 4;
const MAX_PENDING_FRAMES = 8;
const MIN_MASKED_PACKET_BYTES = 0x240;

const initialized = wasm.default().then(() => setRustCore(wasm));
let source=null,decoder=null,config=null,packet=0,pendingFrames=0,pumping=false,ended=false,key=null,generation=0;
function shutdown(){generation++;if(decoder&&decoder.state!=="closed")decoder.close();decoder=null;source=null;}
function failure(error){shutdown();self.postMessage({type:"error",error:error.message??"USM decode failed"});}
async function readPacket(index) {
  const stream = source.video;
  const packet = stream.packets[index];
  const data = new Uint8Array(await source.blob.slice(packet.start, packet.end).arrayBuffer());
  const rate = playbackPolicy("rate", stream.metadata);
  const {frames, bytes, avc} = inspectVideoPacket(data, key, stream.metadata.mpeg_codec, index, rate);
  if (frames) return {frames};
  return {avc, frames:[{data:bytes, type:avc.key ? "key" : "delta", timestamp:playbackPolicy("timestamp", index, rate)}]};
}
async function open(blob,keyHex) {
  shutdown();if(!globalThis.VideoDecoder)throw new Error("WebCodecs VideoDecoder unavailable");
  source=await demuxUsm(blob);key=keyHex??null;const m=source.video.metadata;
  config={codec:m.mpeg_codec===9?"vp09.00.10.08":"",codedWidth:m.width,codedHeight:m.height};
  const {frames:initial, avc}=await readPacket(0);
  if(m.mpeg_codec===5){if(!avc.codec||!avc.pps||!avc.key)throw new Error("H264 SPS/PPS/IDR required");config.codec=avc.codec;}
  const supported=await VideoDecoder.isConfigSupported(config);if(!supported.supported)throw new Error("USM video codec unavailable on this browser");config=supported.config;
  // An unchanged short packet cannot prove a mask key; include the first packet that the mask can affect.
  const maskedPacket = source.video.packets.findIndex(p => p.end - p.start >= MIN_MASKED_PACKET_BYTES);
  await verifyVideo(config, initial, Math.max(0, maskedPacket));
  let audio=null;
  if(source.audio?.metadata&&source.audio.packets.length){const a=source.audio;audio={codec:a.metadata.audio_codec,sampleRate:a.metadata.sampling_rate,channels:a.metadata.num_channels,blob:new Blob(a.packets.map(p=>source.blob.slice(p.start,p.end)))};}
  packet=0;pendingFrames=0;ended=false;
  return {width:m.width,height:m.height,audio,ignored:source.ignored,decrypted:key!==null&&maskedPacket>=0};
}
async function verifyVideo(probeConfig, initial, lastProbe) {
  let proof = 0;
  let failed = null;
  const probe = new VideoDecoder({
    output: frame => { proof++; frame.close(); },
    error: error => { failed = error; },
  });
  try {
    probe.configure(probeConfig);
    for (let index = 0; index <= lastProbe; index++) {
      const frames = index === 0 ? initial : (await readPacket(index)).frames;
      for (const frame of frames) {
        while (probe.decodeQueueSize >= DECODE_QUEUE_TARGET && !failed)
          await new Promise(resolve => probe.addEventListener("dequeue", resolve, {once: true}));
        if (failed) throw new Error("USM video packet/key verification failed");
        probe.decode(new EncodedVideoChunk(frame));
      }
    }
    await probe.flush();
    if (failed || !proof) throw new Error("USM video packet/key verification failed");
  } finally {
    if (probe.state !== "closed") probe.close();
  }
}
async function pump() {
  if(pumping||!decoder||ended)return;pumping=true;const epoch=generation;
  try {
    while(epoch===generation&&packet<source.video.packets.length&&pendingFrames<DECODE_QUEUE_TARGET&&decoder.decodeQueueSize<DECODE_QUEUE_TARGET) {
      const {frames}=await readPacket(packet++);if(epoch!==generation)return;
      for(const frame of frames)decoder.decode(new EncodedVideoChunk(frame));
    }
    if(epoch===generation&&packet===source.video.packets.length){ended=true;await decoder.flush();if(epoch===generation)self.postMessage({type:"end"});}
  }catch(error){if(epoch===generation)failure(error);}finally{pumping=false;}
}
function startDecoder() {
  decoder = new VideoDecoder({
    output: frame => {
      if (pendingFrames >= MAX_PENDING_FRAMES) {
        frame.close();
        failure(new Error("USM frame queue overflow"));
        return;
      }
      pendingFrames++;
      self.postMessage({type: "frame", frame}, [frame]);
    },
    error: failure,
  });
  decoder.configure(config);
  decoder.ondequeue = () => pump();
  pump();
}

self.onmessage=async event=>{
  const {id,type}=event.data;
  try {
    await initialized;
    if(type==="open") {
      const candidates=playbackPolicy("keys",event.data.keyHex,event.data.trustedKeys);
      let value=null;
      for(const candidate of candidates){try{value=await open(event.data.blob,candidate);break;}catch{shutdown();}}
      if(!value)throw new Error("USM codec or key verification failed");
      self.postMessage({id,ok:true,value});
    }
    else if(type==="start")startDecoder();
    else if(type==="consumed"){pendingFrames=Math.max(0,pendingFrames-1);pump();}
    else if(type==="close")shutdown();
  }catch(error){if(id)self.postMessage({id,ok:false,error:error.message});else failure(error);}
};
