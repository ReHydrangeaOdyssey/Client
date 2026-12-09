import {rustCore} from "../shared/rust-core.js";
import {validatePcm} from "./decoded-audio.js";

export async function verifyTrialAudio(data, assets) {
  const {bytes, hash} = await assets.bytes(data.file);
  const stream = new (rustCore().HcaStream)(new Uint8Array(bytes), "", 0);
  try {
    const sampleRate = stream.sample_rate();
    const channels = stream.channel_count();
    validatePcm(stream.pull_pcm(), sampleRate);
    return {hash, sampleRate, channels};
  } finally {
    stream.free();
  }
}
