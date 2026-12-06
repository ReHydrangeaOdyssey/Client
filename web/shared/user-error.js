export function userError(code, message, detail) {
  console.error(code, detail);
  return `${message}\nエラーコード：${code}`;
}
