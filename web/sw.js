const PREFIX = "reorsg-static-";
const VERSION = /^[a-f0-9]{64}$/;
const MANIFEST = "static_manifest.json";
async function cachedManifest(cache, name) {
  if (!name.startsWith(PREFIX) || !VERSION.test(name.slice(PREFIX.length))) return null;
  const marker = await cache.match(new URL("./" + MANIFEST, self.location).href);
  if (!marker) return null;
  const bytes = await marker.clone().arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== name.slice(PREFIX.length)) return null;
  const manifest = await marker.json().catch(() => null);
  return manifest?.schema_version === 2 && Array.isArray(manifest.files) ? manifest : null;
}
async function activeCache() {
  const control = await caches.open("reorsg-active");
  const response = await control.match(new URL("./active", self.location).href);
  return response ? response.text() : null;
}
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  if (event.data?.type !== "activate" || !VERSION.test(event.data.version)) return;
  event.waitUntil((async () => {
    const {version, operationId} = event.data;
    const name = PREFIX + version;
    const cache = await caches.open(name);
    const control = await caches.open("reorsg-active");
    const activeUrl = new URL("./active", self.location);
    const journal = await control.match(new URL("./static-update-journal", self.location));
    const record = journal ? await journal.json().catch(() => null) : null;
    const active = await control.match(activeUrl);
    const current = active ? await active.text() : null;
    if (!Number.isSafeInteger(operationId) || operationId < 1 || record?.operation_id !== operationId ||
        record.stage !== "verified" || record.target_identity?.unit !== "client" ||
        record.target_identity.version !== version || record.base_active_revision !== current ||
        record.manifest_path !== MANIFEST || record.manifest_sha256 !== version ||
        !await cachedManifest(cache, name)) {
      event.ports[0]?.postMessage({ok: false});
      return;
    }
    await control.put(activeUrl, new Response(name));
    event.ports[0]?.postMessage({ok: true});
  })());
});
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    if (event.request.headers.get("X-ReORSG-Redownload") === "1") return fetch(event.request);
    const name = await activeCache();
    if (name) {
      if (!name.startsWith(PREFIX) || !VERSION.test(name.slice(PREFIX.length))) return Response.error();
      const cache = await caches.open(name);
      const url = new URL(event.request.url);
      if (url.pathname.endsWith("/")) url.pathname += "index.html";
      const manifestUrl = new URL("./" + MANIFEST, self.location);
      const manifest = await cachedManifest(cache, name);
      // Boot cached recovery code even if its manifest needs to be downloaded again.
      if (!manifest && url.pathname === manifestUrl.pathname) return Response.error();
      const saved = await cache.match(url.href);
      if (saved) return saved;
      if (!manifest) return Response.error();
      const managed = manifest.files.some(entry => {
        const expected = new URL(entry.path, manifestUrl);
        return expected.origin === url.origin && expected.pathname === url.pathname;
      });
      // An absent Active file must not come from a newer deployment.
      if (managed) return Response.error();
    }
    return fetch(event.request);
  })());
});
