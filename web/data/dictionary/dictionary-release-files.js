import {assetPolicy, boundary, fetchBytes, ok, readBoundedBody, readOpfsFileIfPresent} from "../../shared/io.js";
import {corruptData, invalidPublishedData} from "../distribution/distribution-errors.js";
import {verifiedBytes} from "../distribution/distribution-files.js";

const decoder = new TextDecoder("utf-8", {fatal:true});

export async function cachedDictionaryBytes(cache, url, limit, signal) {
  const response = await cache.match(url);
  if (!response) return null;
  const read = await boundary(() => readBoundedBody(response, limit, undefined, signal));
  signal?.throwIfAborted();
  return read.ok && read.value.ok ? read.value.value : null;
}

export async function fetchDictionaryFile(path, limit, signal, onBytes) {
  const request = () => fetchBytes(path, {dictionaryRelease:true, limit, signal, onBytes});
  const first = await request();
  signal?.throwIfAborted();
  return ["network", "missing"].includes(first.kind) && !first.diagnostic ? request() : first;
}

export function validateReleaseJson(bytes, path, extension) {
  let text;
  try { text = decoder.decode(bytes); }
  catch (exception) {
    return {...invalidPublishedData("dictionary", path, "invalid_utf8"), exception,
      logContext:{stage:"decode_dictionary_json"}};
  }
  const parsed = extension === undefined
    ? assetPolicy("dictionaryManifestV1", text)
    : assetPolicy("dictionaryReleaseText", text, extension);
  if (parsed.ok) return parsed;
  return {...invalidPublishedData("dictionary", path,
    extension === undefined ? "invalid_dictionary_manifest" : "invalid_dictionary_schema"),
    logContext:{stage:"validate_dictionary_json", candidate_diagnostic:parsed.error}};
}

export async function readMatchingDictionary(parts, entry) {
  const file = await readOpfsFileIfPresent([...parts, ...entry.path.split("/")]);
  if (!file) return null;
  const checked = await verifiedBytes(file, entry, "dictionary");
  return checked.ok ? checked : null;
}

export async function acquireReleaseFiles(release, signal, progress, localParts = null, initialStage = null) {
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const oversized = release.manifest.files.find(entry => entry.size_bytes > limit.value);
  if (oversized)
    return {...invalidPublishedData("dictionary", release.prefix + oversized.path, "dictionary_size_limit_exceeded"),
      logContext:{stage:"validate_dictionary_file_size", expected_size:limit.value, actual_size:oversized.size_bytes}};
  const files = new Map();
  const total = release.manifest.files.length;
  const totalBytes = release.manifest.files.reduce((sum, entry) => sum + entry.size_bytes, 0);
  let received = 0;
  const report = () => progress("素材辞書を取得・検証中", files.size, total,
    {received, total:Number.isSafeInteger(totalBytes) ? totalBytes : null});
  report();
  for (const entry of release.manifest.files) {
    signal?.throwIfAborted();
    const path = release.prefix + entry.path;
    let verified = localParts && await readMatchingDictionary(localParts, entry);
    const stagedUrl = initialStage && new URL(path, initialStage.scope);
    let fromStage = false;
    if (!verified && stagedUrl) {
      const cached = await cachedDictionaryBytes(initialStage.cache, stagedUrl, entry.size_bytes, signal);
      const checked = cached && await verifiedBytes(cached, entry, "dictionary");
      if (checked?.ok) {
        verified = checked;
        fromStage = true;
      }
    }
    if (!verified) {
      let fileReceived = 0;
      const result = await fetchDictionaryFile(path, entry.size_bytes, signal, bytes => {
        if (bytes <= fileReceived) return;
        // Count only bytes beyond the largest prefix received for this file.
        received += bytes - fileReceived;
        fileReceived = bytes;
        report();
      });
      if (result.diagnostic === "size_mismatch")
        return {...corruptData("dictionary", path, result.diagnostic), httpStatus:result.httpStatus,
          logContext:{stage:"read_dictionary_release", expected_size:entry.size_bytes, actual_size:result.actualSize,
            expected_sha256:entry.sha256}};
      if (!result.ok) return {...result, dataType:"dictionary",
        logContext:{stage:"fetch_dictionary_release", expected_size:entry.size_bytes, expected_sha256:entry.sha256}};
      verified = await verifiedBytes(result.value, entry, "dictionary");
    }
    if (!verified.ok) return {...verified, path};
    const valid = validateReleaseJson(verified.value, path, entry.path.split("/")[0]);
    if (!valid.ok) return valid;
    signal?.throwIfAborted();
    if (stagedUrl && !fromStage) await initialStage.cache.put(stagedUrl, new Response(verified.value));
    files.set(entry.path, verified.value);
    report();
  }
  return ok(files);
}
