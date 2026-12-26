import { exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import { seal, type Sealed, unseal } from "../lib/crypto";
import type { Db } from "../lib/db";
import type { Env } from "../lib/env";
import { UserError } from "../lib/errors";

const CONTEXT = "push:vapid";
const MAX_DEVICES = 5;
/** 브라우저 회사의 푸시 서버만 받는다. 아무 주소나 받으면 서버가 엉뚱한 곳으로 요청을 보내게 된다. */
const HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

interface Key extends Sealed {
  public_key: string;
}

/** 켜 둔 기기 수와, 푸시 서버가 신호를 받아 준 기기 수 */
export interface Sent {
  devices: number;
  reached: number;
}

interface Subscription {
  endpoint: string;
  origin: string;
}

/** 알림을 기기로 보낸다. 푸시에는 내용을 싣지 않고 신호만 보낸다. 내용은 기기가 로그인된 채로 가져간다. */
export class Push {
  constructor(private readonly env: Env, private readonly server: Db, private readonly userId: string) {}

  async publicKey(): Promise<string> {
    return ((await this.key()) ?? (await this.createKey())).public_key;
  }

  async subscribe(endpoint: string, origin: string): Promise<void> {
    const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (url?.protocol !== "https:" || !HOSTS.test(url.hostname)) throw new UserError("이 브라우저의 알림은 지원하지 않습니다.");
    // 이미 켠 기기라면 아직 띄우지 못한 알림이 있을 수 있으니 받은 곳을 그대로 둔다.
    const [known] = await this.server.update("push_subscriptions", { endpoint: `eq.${endpoint}`, user_id: `eq.${this.userId}` }, { origin });
    if (known) return;
    // 켜기 전의 알림까지 한꺼번에 받지 않게, 지금까지의 것은 받은 것으로 친다.
    const [last] = await this.server.select<{ id: number }>("alerts", { select: "id", user_id: `eq.${this.userId}`, order: "id.desc", limit: 1 });
    await this.server.insert("push_subscriptions", { endpoint, user_id: this.userId, origin, last_alert: last?.id ?? 0 }, "endpoint");
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.server.delete("push_subscriptions", { endpoint: `eq.${endpoint}`, user_id: `eq.${this.userId}` });
  }

  /** 알림을 남기고 켜 둔 기기를 깨운다. */
  async alert(title: string, body: string, chatId: string | null): Promise<Sent> {
    await this.server.insert("alerts", { user_id: this.userId, title, body: body.slice(0, 300), chat_id: chatId });
    return this.signal();
  }

  /** 켜 둔 기기를 깨운다. 푸시 서버가 잠깐 멈췄으면 한 번만 더 보낸다. 그래도 못 가면 다음 신호 때 함께 뜬다. */
  async signal(): Promise<Sent> {
    const [devices, key] = await Promise.all([
      this.server.select<Subscription>("push_subscriptions", { user_id: `eq.${this.userId}`, order: "created_at.desc", limit: MAX_DEVICES }),
      this.key(),
    ]);
    if (!key || !devices.length) return { devices: 0, reached: 0 };
    const secret = await importJWK(JSON.parse(await unseal(this.env, key, CONTEXT)), "ES256");
    const sent = await Promise.all(devices.map(async ({ endpoint, origin }) => {
      const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", typ: "JWT" })
        .setAudience(new URL(endpoint).origin).setSubject(origin).setExpirationTime("12h").sign(secret);
      const send = () => fetch(endpoint, {
        method: "POST", headers: { authorization: `vapid t=${token}, k=${key.public_key}`, ttl: "86400", urgency: "high" },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      let response = await send();
      if (!response || response.status === 429 || response.status >= 500) response = await send();
      if (response?.ok) return true;
      console.error("push", new URL(endpoint).hostname, response?.status);
      // 앱을 지우거나 알림을 끈 기기다.
      if (response?.status === 404 || response?.status === 410) await this.unsubscribe(endpoint);
      return false;
    }));
    return { devices: devices.length, reached: sent.filter(Boolean).length };
  }

  /** 이 기기가 아직 띄우지 않은 알림을 오래된 것부터 준다. 띄웠다고 알려 올 때까지는 다시 불러도 같은 것을 준다. */
  async waiting(endpoint: string): Promise<{ id: number; title: string; body: string; chat_id: string | null }[]> {
    const mine = { user_id: `eq.${this.userId}` };
    const [device] = await this.server.select<{ last_alert: number }>("push_subscriptions", { select: "last_alert", endpoint: `eq.${endpoint}`, ...mine });
    if (!device) return [];
    return this.server.select("alerts", { select: "id,title,body,chat_id", ...mine, id: `gt.${device.last_alert}`, order: "id.asc", limit: 5 });
  }

  async shown(endpoint: string, id: number): Promise<void> {
    // 없는 번호로 앞으로 올 알림까지 건너뛰지 못하게 한다.
    const [alert] = await this.server.select("alerts", { select: "id", id: `eq.${id}`, user_id: `eq.${this.userId}` });
    if (!alert) throw new UserError("없는 알림입니다.", 404);
    await this.server.update("push_subscriptions",
      { endpoint: `eq.${endpoint}`, user_id: `eq.${this.userId}`, last_alert: `lt.${id}` }, { last_alert: id });
  }

  private async key(): Promise<Key | undefined> {
    return (await this.server.select<Key>("push_keys", { id: "eq.vapid" }))[0];
  }

  private async createKey(): Promise<Key> {
    const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
    const { x, y } = await exportJWK(publicKey);
    // 브라우저는 점 하나를 0x04, x, y로 이어 붙인 꼴로 받는다.
    const decode = (part: string) => atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const public_key = btoa(`\x04${decode(x!)}${decode(y!)}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const row = { id: "vapid", public_key, ...(await seal(this.env, JSON.stringify(await exportJWK(privateKey)), CONTEXT)) };
    // 두 기기가 동시에 처음 켜면 먼저 저장된 것을 쓴다.
    return this.server.insert<Key>("push_keys", row).catch(async (error) => {
      const saved = await this.key();
      if (!saved) throw error;
      return saved;
    });
  }
}
