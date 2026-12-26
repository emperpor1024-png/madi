// 화면 파일만 저장해 바로 열리게 한다. /api 응답은 개인 내용이므로 저장하지 않는다.
const CACHE = "madi-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (event.request.mode === "navigate") event.respondWith(shell(event));
  else if (url.pathname.startsWith("/assets/")) event.respondWith(asset(event.request));
});

// 저장된 화면을 먼저 보여 주고 새 버전은 뒤에서 받아 다음에 연다.
async function shell(event) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match("/");
  const fresh = fetch("/").then(async (response) => {
    if (response.ok) {
      const html = await response.clone().text();
      const files = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
      await cache.addAll(files);
      await cache.put("/", response.clone());
      for (const request of await cache.keys()) {
        const { pathname } = new URL(request.url);
        if (pathname !== "/" && !files.includes(pathname)) await cache.delete(request);
      }
    }
    return response;
  });
  if (!saved) return fresh;
  event.waitUntil(fresh.catch(() => undefined));
  return saved;
}

async function asset(request) {
  return (await caches.match(request)) ?? fetch(request);
}
