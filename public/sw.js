/**
 * Offline support for the staff portal.
 * Always asks the network first, so staff never see an old version while they have signal. The saved copy
 * is used only when the network fails or takes longer than WAIT_MS. Keeps the app itself plus any policy
 * document opened on this device. Never handles the admin console or the live-data API.
 */
const CACHE = "gc-portal-v1";
const WAIT_MS = 6000;
const OUTSIDE = ["cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"];

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
  // This first visit loaded before the worker existed, so save the essentials now
  const c = await caches.open(CACHE);
  await Promise.allSettled(["/", "/manifest.json", "/icon-192.png", "https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js"].map((u) => c.add(u)));
})()));

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  const own = url.origin === self.location.origin;
  if (own && (url.pathname.startsWith("/admin") || (url.pathname.startsWith("/api/") && url.pathname !== "/api/policy-file"))) return;
  if (!own && !OUTSIDE.includes(url.hostname)) return;
  const page = req.mode === "navigate";
  if (page && url.pathname !== "/" && url.pathname !== "/index.html") return; // e.g. a document opened directly
  e.respondWith(handle(req, page ? "/" : req));
});

async function handle(req, key) {
  const cache = await caches.open(CACHE);
  const network = fetch(req).then((res) => {
    if (res.ok) cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  network.catch(() => {}); // handled below
  const slow = new Promise((r) => setTimeout(r, WAIT_MS));
  try {
    const first = await Promise.race([network, slow]);
    if (first) return first;
  } catch { /* offline */ }
  return (await cache.match(key)) || network;
}
