import {rustCore} from "../shared/rust-core.js";

function decoded(result) {
  const parsed = JSON.parse(result);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}
export function vp9Frames(data, frameIndex, rate) {
  return decoded(rustCore().vp9_frames(data, frameIndex, rate)).map(({start, end, ...frame}) =>
    ({...frame, data: data.subarray(start, end)}));
}
export function h264Packet(data) { return decoded(rustCore().h264_packet(data)); }
