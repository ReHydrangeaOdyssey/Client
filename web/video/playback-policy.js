import {rustCore} from "../shared/rust-core.js";

export function playbackPolicy(method,...args) {
  const result=JSON.parse(rustCore().video_playback(method,JSON.stringify(args)));
  if(!result.ok)throw new Error(result.error);
  return result.value;
}
