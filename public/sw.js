const CACHE_NAME = "electricpmr-shell-v1";
const START_URLS = ["/estimator", "/estimator/assistant", "/projects"];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(START_URLS.map((url) => cache.add(url).catch(() => undefined)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith("electricpmr-") && name !== CACHE_NAME).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/files/")) return;

  if (request.mode === "navigate") {
    const isAppRoute = ["/estimator", "/projects"].some((path) => url.pathname === path || url.pathname.startsWith(`${path}/`));
    if (!isAppRoute) return;
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request);
        if (response.ok) {
          await cache.put(request, response.clone());
        }
        return response;
      } catch {
        return (await cache.match(request))
          || (await cache.match("/estimator"))
          || new Response("Нет сети. Черновики смет остаются на этом устройстве.", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
      }
    })());
    return;
  }

  const isAppAsset = url.pathname.startsWith("/_astro/")
    || url.pathname.startsWith("/fonts/")
    || url.pathname.startsWith("/logo-")
    || url.pathname.endsWith(".webmanifest");
  if (!isAppAsset) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  })());
});
