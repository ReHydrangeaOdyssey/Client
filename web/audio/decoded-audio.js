import {rustCore} from "../shared/rust-core.js";
import {opfsDirectory, writeFile} from "../shared/io.js";
import {generation, guardedWrite} from "../data/offline-store.js";
import {HcaWorker} from "./decode-worker-client.js";

const CACHE_PATH = ["cache", "temp", "decode"];
const CACHE_FILE = "keys.json";

function cachePolicy(method, ...args) {
  const result = JSON.parse(rustCore().audio_cache(method, JSON.stringify(args)));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function keyCache() {
  try {
    const directory = await opfsDirectory(CACHE_PATH);
    const file = await (await directory.getFileHandle(CACHE_FILE)).getFile();
    return cachePolicy("normalize", await file.text());
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
    return cachePolicy("normalize", "");
  }
}

async function saveKey(epoch, id, filename, hash, key, expected) {
  if (!navigator.locks) return;
  const saved = await guardedWrite(epoch, () => navigator.locks.request("reorsg-hca-key-cache", async () => {
    const value = cachePolicy("update", await keyCache(), id, filename, hash, key, expected);
    if (value === null) return;
    const directory = await opfsDirectory(CACHE_PATH, true);
    await writeFile(directory, CACHE_FILE, new TextEncoder().encode(JSON.stringify(value)));
    return {ok: true};
  }));
  if (saved && !saved.ok) throw new Error(saved.error);
}

export async function prepareDecodedAudio(bytes, hash, filename, codec, {persistKey = true, signal} = {}) {
  signal?.throwIfAborted();
  const usesKeyCache = codec === undefined || codec === "hca";
  const writeKey = usesKeyCache && persistKey;
  const epoch = writeKey ? await generation() : null;
  const id = usesKeyCache ? cachePolicy("id", filename, hash) : null;
  const cached = usesKeyCache ? cachePolicy("select", await keyCache(), id, filename, hash) : "";
  signal?.throwIfAborted();
  const worker = new HcaWorker();
  try {
    const copy = bytes.slice(0);
    const info = await worker.request("open", {bytes: copy, cachedKey: cached, codec}, [copy], signal);
    const first = await worker.request("pull", {}, [], signal);
    signal?.throwIfAborted();
    validatePcm(first.pcm, info.sampleRate);
    if (writeKey && info.verifiedKey) await saveKey(epoch, id, filename, hash, info.verifiedKey);
    else if (writeKey && cached) await saveKey(epoch, id, filename, hash, null, cached);
    return {
      hash, sampleRate: info.sampleRate, channels: info.channels,
      dispose() { /* Immutable compressed bytes are released when all Scene/playback references are gone. */ },
      async open(openSignal) {
        openSignal?.throwIfAborted();
        const session = new HcaWorker();
        const copy = bytes.slice(0);
        try {
          await session.request("open", {bytes: copy, cachedKey: info.verifiedKey, codec}, [copy], openSignal);
          return session;
        } catch (error) {
          session.close();
          throw error;
        }
      },
    };
  } catch (error) {
    if (!signal?.aborted && writeKey && cached && error?.supportCode === "key_not_found")
      await saveKey(epoch, id, filename, hash, null, cached);
    throw error;
  } finally {
    worker.close();
  }
}

export function validatePcm(pcm, rate) {
  if (!(pcm instanceof Float32Array) || typeof rate !== "number" || !rustCore().validate_audio_pcm(pcm, rate))
    throw new Error("Invalid worker PCM");
}
