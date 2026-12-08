import {assetPolicy, boundary, digest, fetchBytes, ok} from "../shared/io.js";
import {rustCore} from "../shared/rust-core.js";
import {corruptData, invalidPublishedData, missingData} from "./data-validation.js";

export async function checkDistributionRevision(currentGameData) {
  const path = "static_manifest.json";
  const limit = assetPolicy("jsonByteLimit");
  if (!limit.ok) return limit;
  const received = await fetchBytes(path, {networkOnly:true, limit:limit.value});
  if (!received.ok) return received;
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return corruptData("manifest", path, "invalid_json");
  const identity = assetPolicy("staticManifestV2", decoded.value, currentGameData);
  if (!identity.ok) return corruptData("manifest", path, identity.error);
  if (!identity.value.game_data_changed) return ok({changed:false});
  const metadata = identity.value.game_data;
  for (const required of ["game_assets_source.json", "game_assets_manifest.json"]) {
    if (!metadata.some(entry => entry.path === required))
      return missingData("game_assets", required, "missing_manifest_entry");
  }
  const files = new Map();
  for (const entry of metadata) {
    const verified = await verifyRevisionMetadata(entry, limit.value);
    if (!verified.ok) return verified;
    files.set(entry.path, verified.value);
  }
  return ok({changed:true, staticRevision:await digest(received.value), source:files.get("game_assets_source.json").metadata,
    manifest:files.get("game_assets_manifest.json").bytes});
}

async function verifyRevisionMetadata(entry, jsonLimit) {
  const {path, size_bytes: size, sha256} = entry;
  const received = await fetchBytes(path, {networkOnly:true, limit:Math.min(size, jsonLimit)});
  if (received.diagnostic === "size_mismatch") return corruptData("game_assets", path, "size_mismatch");
  if (!received.ok) return received;
  if (received.value.byteLength !== size) return corruptData("game_assets", path, "size_mismatch");
  if (await digest(received.value) !== sha256) return corruptData("game_assets", path, "hash_mismatch");
  const decoded = await boundary(() => new TextDecoder("utf-8", {fatal:true}).decode(received.value));
  if (!decoded.ok) return invalidPublishedData("game_assets", path, "invalid_utf8");
  const validated = path === "game_assets_manifest.json"
    ? JSON.parse(rustCore().validate_game_assets_manifest(decoded.value))
    : assetPolicy(path === "game_assets_source.json" ? "sourceText" : "dictionaryDigests", decoded.value);
  return validated.ok ? ok({metadata:validated.value, bytes:received.value})
    : invalidPublishedData("game_assets", path, validated.error);
}
