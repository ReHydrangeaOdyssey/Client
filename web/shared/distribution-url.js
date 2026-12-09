export function fixedBuildScope(address = globalThis.location?.href) {
  if (!address) return null;
  const url = new URL(address);
  if (!/\/builds\/[1-9][0-9]{0,14}\/(?:index\.html)?$/.test(url.pathname)) return null;
  return new URL("../../", url);
}

export function distributionBaseUrl(address = globalThis.location?.href) {
  return fixedBuildScope(address)?.href ?? address;
}
