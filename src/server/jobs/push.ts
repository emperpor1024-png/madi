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
    // 켜기 전의 알림까지 한꺼번에 받지 않게, 지금까지의 것은 받은 것으로 친다.
    const [last] = await this.server.select<{ id: number }>("alerts", { select: "id", user_id: `eq.${this.userId}`, order: "id.desc", limit: 1 });
    await this.server.insert("push_subscriptions", { endpoint, user_id: this.userId, origin, last_alert: last?.id ?? 0 }, "endpoint");
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.server.delete("push_subscriptions", { endpoint: `eq.${endpoint}`, user_id: `eq.${this.userId}` });
  }

  /** 알림을 남기고 켜 둔 기기를 깨운다. 신호를 받은 기기 수를 돌려준다. */
  async alert(title: string, body: string, chatId: string | null): Promise<number> {
    await this.server.insert("alerts", { user_id: this.userId, title, body: body.slice(0, 300), chat_id: chatId });
    return this.signal();
  }

  /** 켜 둔 기기를 깨운다. 신호를 받은 기기 수를 돌려준다. */
  async signal(): Promise<number> {
    const [devices, key] = await Promise.all([
      this.server.select<Subscription>("push_subscriptions", { user_id: `eq.${this.userId}`, order: "created_at.desc", limit: MAX_DEVICES }),
      this.key(),
    ]);
    if (!key || !devices.length) return 0;
    const secret = await importJWK(JSON.parse(await unseal(this.env, key, CONTEXT)), "ES256");
    const sent = await Promise.all(devices.map(async ({ endpoint, origin }) => {
      const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", typ: "JWT" })
        .setAudience(new URL(endpoint).origin).setSubject(origin).setExpirationTime("12h").sign(secret);
      const response = await fetch(endpoint, {
        method: "POST", headers: { authorization: `vapid t=${token}, k=${key.public_key}`, ttl: "86400", urgency: "high" },
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (response?.ok) return true;
      console.error("push", new URL(endpoint).hostname, response?.status);
      // 앱을 지우거나 알림을 끈 기기다.
      if (response?.status === 404 || response?.status === 410) await this.unsubscribe(endpoint);
      return false;
    }));
    return sent.filter(Boolean).length;
  }

  /** 이 기기가 아직 보여 주지 않은 알림을 가져간다. */
  take(endpoint: string): Promise<{ id: number; title: string; body: string; chat_id: string | null }[]> {
    return this.server.rpc("take_alerts", { p_user: this.userId, p_endpoint: endpoint });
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
