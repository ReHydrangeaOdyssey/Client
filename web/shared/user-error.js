export function userError(code, message, detail) {
  console.error(code, detail);
  return `${message}\nエラーコード：${code}`;
}

export function storageError(failure, fallbackCode, fallbackMessage, detail = failure.error) {
  if (failure.kind === "storage_full")
    return userError("STORAGE_FULL", "保存領域に空きがありません。空き容量を確保してからお試しください。", detail);
  if (failure.code === "STORAGE_LOCK_UNAVAILABLE")
    return userError(failure.code, "このブラウザーではゲームデータを安全に保存できません。", detail);
  if (failure.code === "STORAGE_BUSY")
    return userError(failure.code, "別の操作でデータを保存しています。その操作が終わってからお試しください。", detail);
  return userError(fallbackCode, fallbackMessage, detail);
}
