// 화면 파일만 저장해 바로 열리게 한다. /api 응답은 개인 내용이므로 저장하지 않는다.
const CACHE = "madi-shell-v3";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(replace()));

/** 예전 판의 화면은 스스로 바뀌지 못하고 남을 때가 있다. 저장된 것을 지우고, 열려 있는 화면을 새로 연다. */
async function replace() {
  await self.clients.claim();
  const old = await Promise.all(["madi-shell-v1", "madi-shell-v2"].map((name) => caches.delete(name)));
  if (!old.includes(true)) return;
  // 새 화면은 이 일이 끝나야 열리므로, 열리기를 기다리면 서로 기다리다 멈춘다.
  for (const client of await self.clients.matchAll({ type: "window" })) void client.navigate(client.url).catch(() => undefined);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (event.request.mode === "navigate") event.respondWith(shell(event));
  else if (url.pathname.startsWith("/assets/")) event.respondWith(asset(event.request));
});

// 새 화면을 잠깐 기다리고, 늦거나 끊기면 저장된 화면을 보여 준다. 새 버전은 뒤에서 마저 받는다.
const WAIT_MS = 800;

async function shell(event) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match("/");
  const fresh = fetch("/").then(async (response) => {
    // 저장할 자리가 없어도 받은 화면은 보여 준다.
    if (response.ok) await keep(cache, response.clone()).catch((error) => console.warn("shell", error));
    return response;
  });
  if (!saved) return fresh;
  // 새 판이 있는 것을 알고 여는 것이면 늦어도 새 화면을 기다린다.
  if (new URL(event.request.url).searchParams.has("new")) return fresh.catch(() => saved);
  event.waitUntil(fresh.catch(() => undefined));
  return Promise.race([fresh.catch(() => saved), new Promise((done) => setTimeout(done, WAIT_MS, saved))]);
}

/** 파일을 다 저장한 뒤에야 화면을 바꾼다. 도중에 실패하면 예전 화면과 그 파일이 그대로 남는다. */
async function keep(cache, response) {
  const html = await response.clone().text();
  const files = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  await cache.addAll(files);
  await cache.put("/", response);
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/" && !files.includes(pathname)) await cache.delete(request);
  }
}

async function asset(request) {
  return (await caches.match(request)) ?? fetch(request);
}

// 푸시에는 내용이 없다. 신호를 받으면 로그인된 채로 내용을 가져와 보여 준다.
self.addEventListener("push", (event) => event.waitUntil(showAlerts()));

async function showAlerts() {
  const endpoint = (await self.registration.pushManager.getSubscription())?.endpoint ?? "";
  const post = (path, body) => fetch(`/api/alerts/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint, ...body }),
  });
  let count = 0;
  try {
    // 오래된 것부터 다섯 개씩 빌 때까지 받는다. 띄운 뒤에야 띄웠다고 알리므로, 도중에 꺼지면 다음 신호 때 다시 온다. 번호가 같으면 겹쳐 뜨지 않는다.
    for (let round = 0; round < 20; round++) {
      const alerts = await post("waiting").then((response) => (response.ok ? response.json() : []));
      if (!alerts.length) break;
      for (const { id, title, body, chat_id } of alerts) {
        await self.registration.showNotification(title, { body, tag: String(id), icon: "/icon-192.png", data: chat_id ? `/#/c/${chat_id}` : "/" });
        count++;
      }
      if (!(await post("shown", { id: alerts.at(-1).id })).ok) break;
    }
  } catch (error) {
    console.error("alerts", error);
  }
  // 신호를 받고 아무것도 보여 주지 않으면 iPhone이 알림을 끊는다.
  if (!count) await self.registration.showNotification("마디", { body: "새 소식이 있습니다.", tag: "madi", data: "/" });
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
