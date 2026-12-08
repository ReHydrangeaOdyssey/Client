import {decodeRustResult, rustCore} from "../shared/rust-core.js";

export function vp9Frames(data, frameIndex, rate) {
  return decodeRustResult(rustCore().vp9_frames(data, frameIndex, rate)).map(({start, end, ...frame}) =>
    ({...frame, data: data.subarray(start, end)}));
}
export function h264Packet(data) { return decodeRustResult(rustCore().h264_packet(data)); }
