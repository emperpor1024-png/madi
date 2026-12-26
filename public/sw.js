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

// 푸시에는 내용이 없다. 신호를 받으면 로그인된 채로 내용을 가져와 보여 준다.
self.addEventListener("push", (event) => event.waitUntil(showAlerts()));

async function showAlerts() {
  const device = await self.registration.pushManager.getSubscription();
  const alerts = await fetch("/api/alerts/take", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: device?.endpoint ?? "" }),
  }).then((response) => (response.ok ? response.json() : []), () => []);
  // 신호를 받고 아무것도 보여 주지 않으면 iPhone이 알림을 끊는다.
  if (!alerts.length) return self.registration.showNotification("마디", { body: "새 소식이 있습니다.", tag: "madi", data: "/" });
  await Promise.all(alerts.map(({ id, title, body, chat_id }) =>
    self.registration.showNotification(title, { body, tag: String(id), icon: "/icon-192.png", data: chat_id ? `/#/c/${chat_id}` : "/" })));
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!open) return self.clients.openWindow(event.notification.data);
    open.postMessage({ open: event.notification.data });
    return open.focus();
  })());
});
