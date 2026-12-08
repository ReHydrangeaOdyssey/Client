import {CHARACTER_FALLBACK} from "./asset-source.js";
import {boundary, ok, opfsDirectory} from "../shared/io.js";
import {corruptData} from "./data-validation.js";
import {storeStaticFile, verifiedBytes, verifyCachedStaticFile} from "./distribution-files.js";
import {trackDestinationWrites, verifyAssetWriterStopped} from "./asset-writer-state.js";

const separatelyVerifiedFallbackPath = CHARACTER_FALLBACK.slice(2);

function writesToOpfs(path, unavailable) {
  // The GameAssets loader verifies and stores the shared fallback separately.
  return !unavailable.has(path) && path !== separatelyVerifiedFallbackPath;
}

export async function verifyPublishedFiles(manifest, planned, unavailable) {
  await verifyAssetWriterStopped();
  for (const [index, entry] of manifest.files.entries()) {
    if (!writesToOpfs(entry.path, unavailable)) continue;
    const parts = planned.files[index].parts;
    const readback = await boundary(async () => {
      const parent = await opfsDirectory(parts.slice(0, -1));
      const handle = await parent.getFileHandle(parts.at(-1));
      return verifiedBytes(await handle.getFile(), entry, "static");
    });
    if (!readback.ok) return corruptData("static", entry.path, readback.error);
    if (!readback.value.ok) return readback.value;
  }
  return ok(null);
}

export async function persistDistributionFiles({cache, manifest, planned, staged, unavailable, operationId, onProgress}) {
  // No existing file is touched until every candidate byte sequence has been verified.
  // Once publication starts, finish its existing readback and activation boundary.
  const destinations = manifest.files.flatMap((entry, index) =>
    writesToOpfs(entry.path, unavailable) ? ["./" + planned.files[index].parts.join("/")] : []);
  onProgress("配布ファイルを保存中", 0, manifest.files.length);
  return trackDestinationWrites(operationId, destinations, async () => {
    for (const [index, entry] of manifest.files.entries()) {
      if (unavailable.has(entry.path)) continue;
      let bytes = staged.get(entry.path);
      if (writesToOpfs(entry.path, unavailable)) {
        const parts = planned.files[index].parts;
        const saved = await storeStaticFile(parts, bytes, entry, "static");
        if (!saved.ok) return saved;
        bytes = saved.value;
      }
      const url = new URL("./" + entry.path, location.href);
      const type = planned.files[index].content_type;
      await cache.put(url, new Response(bytes, {headers: {"Content-Type": type}}));
      const verified = await verifyCachedStaticFile(cache, url, entry, "static");
      if (!verified.ok) return verified;
      onProgress("配布ファイルを保存中", index + 1, manifest.files.length);
    }
    return ok(null);
  });
}
