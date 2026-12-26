import type { ConnectionId, ConnectionState } from "../../shared/types";
import { randomToken, seal, sha256, unseal } from "../lib/crypto";
import type { Db } from "../lib/db";
import type { Env } from "../lib/env";
import { UserError } from "../lib/errors";
import { inspectToken } from "./github";
import {
  CALENDAR, CALENDAR_WRITE, ConnectionExpired, consentUrl, exchangeCode, GMAIL, GMAIL_WRITE, googleReady, refreshAccess, revoke,
} from "./google";

const TRANSACTION_MS = 10 * 60_000;
/** 남은 시간이 이보다 짧은 접근 토큰은 미리 새로 받는다. */
const SPARE_MS = 2 * 60_000;

interface Row {
  id: string;
  user_id: string;
  provider: ConnectionId;
  account: string;
  scopes: string[];
  ciphertext: string;
  iv: string;
  key_version: number;
  status: "active" | "expired";
  expires_at: string | null;
}

interface Transaction {
  user_id: string;
  provider: "google";
  ciphertext: string;
  iv: string;
  key_version: number;
}

type GoogleSecret = { refresh: string; access: string; accessUntil: number };
type GithubSecret = { token: string };

export interface Access {
  token: string;
  account: string;
  scopes: string[];
}

const SCOPE_LABELS = [
  [GMAIL, "메일 읽기"], [CALENDAR, "일정 읽기"], [GMAIL_WRITE, "메일 쓰기"], [CALENDAR_WRITE, "일정 쓰기"],
] as const;

const LABELS = { google: "구글", github: "GitHub" };

/** 연결 번호까지 묶어 암호화하므로, 암호문을 다른 연결로 옮기면 열리지 않는다. */
const context = (row: { id: string; user_id: string; provider: ConnectionId }) =>
  `connection:${row.id}:${row.user_id}:${row.provider}`;

/** 외부 서비스의 토큰을 다루는 유일한 곳. 토큰은 도구에만 건네고 화면으로는 내보내지 않는다. */
export class Connections {
  private readonly opened = new Map<ConnectionId, Promise<Access>>();
  private rows?: Row[];

  constructor(
    private readonly env: Env,
    private readonly server: Db,
    private readonly userId: string,
  ) {}

  async list(): Promise<ConnectionState[]> {
    // 바로 이어서 access()가 쓰므로 한 번에 읽어 둔다.
    const rows = (this.rows = await this.server.select<Row>("connections", { user_id: `eq.${this.userId}` }));
    return (["google", "github"] as const).map((id) => {
      const row = rows.find((r) => r.provider === id);
      return {
        id,
        ready: id === "github" || googleReady(this.env),
        account: row?.account ?? null,
        expired: row?.status === "expired" || (!!row?.expires_at && Date.parse(row.expires_at) < Date.now()),
        expiresAt: row?.expires_at ?? null,
        missing: id === "google" && row
          ? SCOPE_LABELS.filter(([scope]) => !row.scopes.includes(scope)).map(([, label]) => label)
          : [],
      };
    });
  }

  /** 구글 로그인 주소를 만든다. browser는 이 브라우저의 쿠키에만 두는 값이다. */
  async startGoogle(redirectUri: string): Promise<{ url: string; browser: string }> {
    if (!googleReady(this.env)) {
      throw new UserError("Cloudflare의 madi 설정에 GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET을 먼저 넣어 주세요.", 503);
    }
    const [state, browser, verifier] = [randomToken(), randomToken(), randomToken()];
    const stateHash = await sha256(state);
    await this.server.delete("oauth_transactions", { user_id: `eq.${this.userId}` });
    await this.server.insert("oauth_transactions", {
      state_hash: stateHash, browser_hash: await sha256(browser), user_id: this.userId, provider: "google",
      ...(await seal(this.env, verifier, `oauth:${stateHash}`)),
      expires_at: new Date(Date.now() + TRANSACTION_MS).toISOString(),
    });
    return { url: consentUrl(this.env, { redirectUri, state, challenge: await sha256(verifier) }), browser };
  }

  /**
   * 구글에서 돌아온 요청을 마무리한다. 이때는 로그인 쿠키(Strict)가 오지 않으므로
   * 시작할 때 남긴 기록이 누구의 연결인지 알려 준다. 기록은 지우면서 읽어 한 번만 쓰인다.
   */
  static async finishGoogle(
    env: Env, server: Db, input: { state: string; browser: string; code: string; redirectUri: string },
  ): Promise<void> {
    const stateHash = await sha256(input.state);
    const [found] = await server.delete<Transaction>("oauth_transactions", {
      state_hash: `eq.${stateHash}`, browser_hash: `eq.${await sha256(input.browser)}`,
      expires_at: `gt.${new Date().toISOString()}`,
    });
    if (!found) throw new UserError("연결을 시작한 브라우저가 아니거나 시간이 지났습니다.");
    const verifier = await unseal(env, found, `oauth:${stateHash}`);
    const { account, scopes, ...secret } = await exchangeCode(env, { code: input.code, verifier, redirectUri: input.redirectUri });
    if (!scopes.includes(GMAIL) && !scopes.includes(CALENDAR)) {
      throw new UserError("메일과 캘린더 권한이 모두 빠졌습니다. 동의 화면에서 항목을 체크해 주세요.");
    }
    await new Connections(env, server, found.user_id).save("google", { account, scopes, expiresAt: null }, secret);
  }

  async saveGithub(token: string): Promise<void> {
    const { account, expiresAt } = await inspectToken(token);
    await this.save("github", { account, scopes: [], expiresAt }, { token });
  }

  /** 연결을 지운다. 구글에는 권한을 거두라고도 알리고, 그게 됐는지 돌려준다. */
  async remove(id: ConnectionId): Promise<boolean> {
    const [row] = await this.server.delete<Row>("connections", this.mine(id));
    if (!row || id !== "google" || row.status === "expired") return true;
    const secret = await this.open<GoogleSecret>(row).catch(() => null);
    return !!secret && revoke(secret.refresh);
  }

  /** 도구가 쓸 접근 토큰. 한 요청 안에서는 한 번만 읽는다. */
  access(id: ConnectionId): Promise<Access> {
    let pending = this.opened.get(id);
    if (!pending) this.opened.set(id, (pending = this.load(id)));
    return pending;
  }

  private async load(id: ConnectionId): Promise<Access> {
    const row = this.rows
      ? this.rows.find((r) => r.provider === id)
      : (await this.server.select<Row>("connections", this.mine(id)))[0];
    if (!row) throw new UserError(`${LABELS[id]}이 연결되어 있지 않습니다. 설정에서 연결해 주세요.`);
    if (row.status === "expired") throw expired(id);
    if (id === "github") return { token: (await this.open<GithubSecret>(row)).token, account: row.account, scopes: [] };

    const secret = await this.open<GoogleSecret>(row);
    if (secret.accessUntil - Date.now() > SPARE_MS) return { token: secret.access, account: row.account, scopes: row.scopes };
    try {
      const fresh = { ...secret, ...(await refreshAccess(this.env, secret.refresh)) };
      // 그사이 다시 연결했다면 id가 달라 아무것도 바꾸지 않는다.
      await this.server.update("connections", { ...this.mine(id), id: `eq.${row.id}` },
        await seal(this.env, JSON.stringify(fresh), context(row)));
      return { token: fresh.access, account: row.account, scopes: row.scopes };
    } catch (error) {
      if (!(error instanceof ConnectionExpired)) throw error;
      await this.server.update("connections", { ...this.mine(id), id: `eq.${row.id}` }, { status: "expired" });
      throw expired(id);
    }
  }

  private async save(
    provider: ConnectionId, info: { account: string; scopes: string[]; expiresAt: string | null }, secret: GoogleSecret | GithubSecret,
  ) {
    const row = { id: crypto.randomUUID(), user_id: this.userId, provider };
    await this.server.insert("connections", {
      ...row, account: info.account, scopes: info.scopes, expires_at: info.expiresAt, status: "active",
      created_at: new Date().toISOString(), ...(await seal(this.env, JSON.stringify(secret), context(row))),
    }, "user_id,provider");
  }

  private mine(id: ConnectionId) {
    return { user_id: `eq.${this.userId}`, provider: `eq.${id}` };
  }

  private async open<T>(row: Row): Promise<T> {
    try {
      return JSON.parse(await unseal(this.env, row, context(row)));
    } catch {
      throw new UserError(`저장된 ${LABELS[row.provider]} 연결을 열 수 없습니다. 설정에서 다시 연결해 주세요.`);
    }
  }
}

const expired = (id: ConnectionId) => new UserError(`${LABELS[id]} 연결이 끝났습니다. 설정에서 다시 연결해 주세요.`);
