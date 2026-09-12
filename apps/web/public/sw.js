/*
 * Lyra service worker — deliberately tiny.
 *
 * Its one real job is the Web Share Target: when Android's share sheet POSTs
 * clips to /share, the browser hands that request to the service worker (a
 * page cannot receive a multipart navigation). We park the files in the Cache
 * API under a stable name and redirect to the Quick Cut page, which reads them
 * back and uploads them. Nothing else is intercepted, nothing is cached for
 * offline use — the editor talks to a live engine and must never serve a stale
 * shell.
 */
const SHARE_CACHE = "lyra-shared-v1";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.pathname !== "/share") return;

  event.respondWith(
    (async () => {
      try {
        const form = await event.request.formData();
        const files = form.getAll("media").filter((f) => f && typeof f === "object" && "size" in f);
        const cache = await caches.open(SHARE_CACHE);
        // Start clean: a share is a new batch, not an addition to a stale one.
        for (const key of await cache.keys()) await cache.delete(key);
        let n = 0;
        for (const file of files) {
          n++;
          const name = file.name || `shared-${n}`;
          await cache.put(
            new Request(`/__shared/${n}`),
            new Response(file, {
              headers: {
                "Content-Type": file.type || "application/octet-stream",
                "X-Filename": encodeURIComponent(name),
                "X-Last-Modified": String(file.lastModified || Date.now()),
              },
            }),
          );
        }
        const title = form.get("title") || form.get("text") || "";
        const q = new URLSearchParams({ shared: String(n) });
        if (title) q.set("title", String(title).slice(0, 80));
        return Response.redirect(`/quick?${q.toString()}`, 303);
      } catch (err) {
        return Response.redirect(`/quick?shareError=1`, 303);
      }
    })(),
  );
});
