import initialize, {AdxStream, HcaStream} from "../pkg/reorsg_client.js";
const ready=initialize();let stream=null;
self.onmessage=async event=>{
  const {id,type}=event.data;
  try {
    await ready;
    if(type==="open") {
      if(event.data.codec!==undefined&&!["hca","adx"].includes(event.data.codec))throw new Error("Unsupported audio codec");
      stream?.free();stream=event.data.codec==="adx"?new AdxStream(new Uint8Array(event.data.bytes)):new HcaStream(new Uint8Array(event.data.bytes),event.data.cachedKey??"",event.data.subkey??0);
      self.postMessage({id,ok:true,value:{sampleRate:stream.sample_rate(),channels:stream.channel_count(),verifiedKey:stream.verified_key()}});
    } else if(type==="pull") {
      if(!stream)throw new Error("HCA stream not open");
      const pcm=stream.pull_pcm();
      self.postMessage({id,ok:true,value:{pcm,eof:stream.finished()}},[pcm.buffer]);
    } else if(type==="reset") {stream.reset();self.postMessage({id,ok:true,value:null});}
    else throw new Error("Unknown audio worker request");
  }catch{self.postMessage({id,ok:false,error:"HCA decoding or key verification failed"});}
};
