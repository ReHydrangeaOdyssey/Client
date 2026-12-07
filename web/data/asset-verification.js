import {assetHash} from "./asset-blob.js";
import {assetImportTransaction} from "./offline-store.js";

export async function verifyStoredAsset(path, file) {
  const record = await assetImportTransaction(({verification, handle, complete}) => {
    const request = verification.get(path);
    request.onsuccess = handle(() => complete(request.result));
  }, false, true);
  if (record === undefined) return null;
  if (record.schema_version !== 1 || record.path !== path ||
      typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256) ||
      record.size_bytes !== file.size || record.sha256 !== await assetHash(file))
    throw Object.assign(new Error("保存済み素材が検証記録と一致しません: " + path),
      {supportCode: "ASSET_LOCAL_HASH_MISMATCH"});
  return record.sha256;
}

export function forgetAssetVerification(paths) {
  return assetImportTransaction(({verification}) => {
    for (const path of paths) verification.delete(path);
  }, true, true);
}
