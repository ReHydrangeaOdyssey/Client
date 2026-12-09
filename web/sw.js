const CLIENT_BUILD_ID = 0;
const PREFIX = "reorsg-static-";
const VERSION = /^[a-f0-9]{64}$/;
const MANIFEST = "static_manifest.json";
const CONTROL_CACHE = "reorsg-active";
const ACTIVE_POINTER = "./active";
const STATIC_ACTIVATION_LOCK = "reorsg-static-activation";

function manifestUrl() {
  return new URL("./" + MANIFEST, self.location);
}
async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digits = "0123456789abcdef";
  let hex = "";
  // Each byte becomes two hex digits: high nibble first, then low nibble.
  for (const byte of digest) hex += digits[byte >>> 4] + digits[byte & 0xf];
  return hex;
}
function cacheRevision(name) {
  const revision = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : "";
  return VERSION.test(revision) ? revision : null;
}

async function cachedManifest(cache, revision) {
  const marker = await cache.match(manifestUrl().href);
  if (!marker) return null;
  const bytes = await marker.arrayBuffer();
  if (await sha256(bytes) !== revision) return null;
  try {
    const manifest = JSON.parse(new TextDecoder().decode(bytes));
    return manifest?.schema_version === 2 && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}
async function bootCacheVerified(cache, name) {
  const revision = cacheRevision(name);
  if (revision === null) return false;
  const manifest = await cachedManifest(cache, revision);
  if (!manifest) return false;
  const required = manifest.files.filter(entry => entry.required_for === "client");
  if (!required.some(entry => entry.path === "./index.html")) return false;
  for (const entry of required) {
    if (!await bootEntryVerified(cache, entry)) return false;
  }
  return true;
}
async function bootEntryVerified(cache, entry) {
  const url = new URL(entry.path, self.location);
  if (url.origin !== self.location.origin) return false;
  const response = await cache.match(url.href);
  if (!response) return false;
  const bytes = await response.arrayBuffer();
  return bytes.byteLength === entry.size_bytes && await sha256(bytes) === entry.sha256;
}
async function activeCache() {
  const control = await caches.open(CONTROL_CACHE);
  const response = await control.match(new URL(ACTIVE_POINTER, self.location).href);
  return response ? response.text() : null;
}
async function matchesActivation(control, {version, operationId, replacement}, active) {
  const journal = await control.match(new URL("./static-update-journal", self.location));
  const record = journal ? await journal.json().catch(() => null) : null;
  return record?.operation_id === operationId && record.stage === "verified" &&
    Boolean(record.replacement) === (replacement === true) &&
    record.target_identity?.unit === "client" && record.target_identity.version === version &&
    record.base_active_revision === active && record.manifest_path === MANIFEST &&
    record.manifest_sha256 === version;
}
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  if (event.data?.type === "distribution-build") {
    event.ports[0]?.postMessage({clientBuildId: CLIENT_BUILD_ID});
    return;
  }
  if (event.data?.type !== "activate" || !VERSION.test(event.data.version)) return;
  event.waitUntil(activateDistribution(event).catch(() => false)
    .then(ok => event.ports[0]?.postMessage({ok})));
});

async function activateDistribution(event) {
  const {version, operationId, deadline, replacement} = event.data;
  if (!Number.isSafeInteger(operationId) || operationId < 1 ||
      !Number.isSafeInteger(deadline) || Date.now() >= deadline) return false;
  const name = PREFIX + version;
  const cache = await caches.open(name);
  const control = await caches.open(CONTROL_CACHE);
  const current = await activeCache();
  if (!await matchesActivation(control, event.data, current) ||
      !await bootCacheVerified(cache, name).catch(() => false)) return false;
  const commit = async () => {
    if (replacement) {
      const windows = await self.clients.matchAll({type:"window",includeUncontrolled:true});
      if (!event.source?.id || windows.some(client => client.id !== event.source.id)) return false;
    }
    if (!await matchesActivation(control, event.data, current) || await activeCache() !== current ||
        Date.now() >= deadline)
      return false;
    await control.put(new URL(ACTIVE_POINTER, self.location), new Response(name));
    return true;
  };
  if (!navigator.locks) return false;
  return navigator.locks.request(STATIC_ACTIVATION_LOCK, {mode:"exclusive"}, commit);
}
async function fetchDistributionFile(request) {
  if (request.headers.get("X-ReORSG-Update-Manifest") === "1") {
    if (request.url !== manifestUrl().href) return Response.error();
    return fetch(request, {cache:"no-store", mode:"same-origin", redirect:"error"});
  }
  if (request.headers.get("X-ReORSG-Redownload") === "1") return fetch(request);
  const name = await activeCache();
  if (!name) return fetch(request);
  const revision = cacheRevision(name);
  if (revision === null) return Response.error();
  const cache = await caches.open(name);
  const url = new URL(request.url);
  if (url.pathname.endsWith("/")) url.pathname += "index.html";
  const manifestLocation = manifestUrl();
  const manifest = await cachedManifest(cache, revision);
  // Boot cached recovery code even if its manifest needs to be downloaded again.
  if (!manifest && url.pathname === manifestLocation.pathname) return Response.error();
  const saved = await cache.match(url.href);
  if (saved) return saved;
  if (!manifest) return Response.error();
  const managed = manifest.files.some(entry => {
    const expected = new URL(entry.path, manifestLocation);
    return expected.origin === url.origin && expected.pathname === url.pathname;
  });
  // An absent Active file must not come from a newer deployment.
  return managed ? Response.error() : fetch(request);
}

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetchDistributionFile(event.request));
});
