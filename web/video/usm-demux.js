import {rustCore} from "../shared/rust-core.js";

function decoded(text) {
  const result = JSON.parse(text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function utfTable(buffer) { return decoded(rustCore().usm_utf_table(new Uint8Array(buffer))); }
export async function demuxUsm(blob) {
  if (!(blob instanceof Blob) || blob.size < 32) throw new Error("Invalid USM input");
  const core = new (rustCore().UsmDemuxCore)();
  try {
    let at = 0;
    while (at < blob.size) {
      const header = new Uint8Array(await blob.slice(at, at + 32).arrayBuffer());
      const chunk = decoded(core.header(header, blob.size));
      if (chunk.metadata) decoded(core.metadata(new Uint8Array(await blob.slice(chunk.start, chunk.end).arrayBuffer())));
      at = chunk.next;
    }
    return {blob, ...decoded(core.finish(blob.size))};
  } finally { core.free(); }
}
