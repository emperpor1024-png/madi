import { useEffect, useState } from "preact/hooks";
import { api } from "./api";
import { useAction } from "./ui";

const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** 이 기기의 알림을 켜고 끈다. */
export function Notifications() {
  const [on, setOn] = useState<boolean>();
  const { busy, error, run } = useAction();

  useEffect(() => {
    if (supported) void navigator.serviceWorker.ready.then((sw) => sw.pushManager.getSubscription()).then((s) => setOn(!!s && Notification.permission === "granted"));
  }, []);

  // iPhone은 누른 그 순간에만 허락을 물을 수 있어 가장 먼저 묻는다.
  const enable = () => run(async () => {
    if ((await Notification.requestPermission()) !== "granted") throw new Error(/iPhone|iPad/.test(navigator.userAgent)
      ? "알림이 막혀 있습니다. iPhone 설정의 알림에서 마디를 허용해 주세요."
      : "알림이 막혀 있습니다. 브라우저의 사이트 설정에서 알림을 허용해 주세요.");
    const [sw, { key }] = await Promise.all([navigator.serviceWorker.ready, api.pushKey()]);
    // 예전 구독이 남아 있으면 키가 달라 새로 만들지 못할 수 있다.
    await (await sw.pushManager.getSubscription())?.unsubscribe();
    const subscription = await sw.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    try {
      await api.pushOn(subscription.endpoint);
    } catch (e) {
      await subscription.unsubscribe();
      throw e;
    }
    setOn(true);
  });

  const disable = () => run(async () => {
    const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (subscription) {
      await api.pushOff(subscription.endpoint);
      await subscription.unsubscribe();
    }
    setOn(false);
  });

  return (
    <section class="provider">
      <div class="head">
        <h3>이 기기</h3>
        <span class={on ? "on" : ""}>{on ? "켜짐" : "꺼짐"}</span>
        {supported && on !== undefined && <button class="plain" disabled={busy} onClick={on ? disable : enable}>{busy ? "바꾸는 중" : on ? "끄기" : "켜기"}</button>}
      </div>
      {!supported && <p class="hint">iPhone에서는 Safari의 공유 버튼에서 홈 화면에 추가한 뒤, 그 아이콘으로 열어야 켤 수 있습니다.</p>}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}
