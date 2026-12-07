import {rustCore} from "../shared/rust-core.js";

const CHUNK_BYTES = 1 << 20;

async function readChunks(file, signal, use) {
  for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
    signal?.throwIfAborted();
    const end = Math.min(file.size, offset + CHUNK_BYTES);
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    if (bytes.length !== end - offset) throw new Error("Asset source changed while reading");
    signal?.throwIfAborted();
    await use(bytes);
  }
}

export async function assetHash(file, signal) {
  if (!file) return null;
  const hash = new (rustCore().AssetSha256)();
  try {
    await readChunks(file, signal, bytes => hash.push(bytes));
    return hash.hex();
  } finally {
    hash.free();
  }
}

export async function writeAssetBlob(directory, name, file, signal) {
  const handle = await directory.getFileHandle(name, {create: true});
  return {handle, hash: await writeAssetHandle(handle, file, signal)};
}

export function writeAssetHandle(handle, file, signal) {
  return writeAssetStream(handle, use => readChunks(file, signal, use), signal);
}

export function writeAssetSource(handle, source, signal) {
  return source.streamChunks
    ? writeAssetStream(handle, use => source.streamChunks(signal, use), signal)
    : writeAssetHandle(handle, source, signal);
}

export async function writeAssetStream(handle, stream, signal) {
  const writer = await handle.createWritable();
  const hash = new (rustCore().AssetSha256)();
  try {
    await stream(async bytes => {
      hash.push(bytes);
      await writer.write(bytes);
    });
    signal?.throwIfAborted();
    await writer.close();
    return hash.hex();
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      throw Object.assign(new AggregateError([error, abortError], error.message), {ioStopUnconfirmed: true});
    }
    throw error;
  } finally {
    hash.free();
  }
}
