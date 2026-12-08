import {digest, fetchBytes, ok} from "../shared/io.js";
import {corruptData, missingData} from "./data-validation.js";
import {verifiedBytes} from "./distribution-files.js";

export async function collectDistributionFiles({
  files, baseUrl, cache, stagingCache, priorCache, reuseActive, networkOnly, stageRevision,
  signal, onProgress, scenePaths, unavailable,
}) {
  const staged = new Map();
  const task = reuseActive ? "保存済み配布ファイルを検証中" : "配布ファイルを取得・検証中";
  const bytesTotal = files.reduce((sum, entry) => sum + entry.size_bytes, 0);
  let receivedBytes = 0;
  onProgress(task, 0, files.length);
  for (const entry of files) {
    signal?.throwIfAborted();
    const acquired = await (async () => {
      const url = new URL("./" + entry.path, baseUrl);
      let bytes;
      if (reuseActive) {
        const cached = await cache.match(url);
        if (!cached) return missingData("static", entry.path, "missing_cached_file");
        bytes = await verifiedBytes(await cached.blob(), entry, "static");
      } else {
        const cached = networkOnly && !stageRevision ? null : await stagingCache.match(url);
        if (cached) bytes = await verifiedBytes(await cached.blob(), entry, "static");
        if (!bytes?.ok && priorCache) {
          const previous = await priorCache.match(url);
          if (previous) bytes = await verifiedBytes(await previous.blob(), entry, "static");
          if (bytes?.ok) await stagingCache.put(url, new Response(bytes.value));
        }
        if (!bytes?.ok) {
          let currentBytes = 0;
          bytes = await fetchBytes(entry.path, {networkOnly, limit: entry.size_bytes, signal, onBytes: count => {
            currentBytes = count;
            onProgress(task, staged.size, files.length,
              {received: receivedBytes + currentBytes, total: bytesTotal});
          }});
          receivedBytes += currentBytes;
          signal?.throwIfAborted();
          if (bytes.diagnostic === "size_mismatch") return corruptData("static", entry.path, bytes.diagnostic);
          if (!bytes.ok) return bytes;
          if (bytes.value.byteLength !== entry.size_bytes || await digest(bytes.value) !== entry.sha256)
            return corruptData("static", entry.path, "size_or_hash_mismatch");
          await stagingCache.put(url, new Response(bytes.value));
        }
      }
      return bytes;
    })();
    if (!acquired.ok) {
      if (stageRevision || (!scenePaths.has(entry.path) && entry.required_for !== "optional")) return acquired;
      unavailable.set(entry.path, acquired);
      continue;
    }
    staged.set(entry.path, acquired.value);
    onProgress(task, staged.size, files.length);
  }
  return ok(staged);
}
