import { decodeJwt } from "jose";
import type { Env } from "../lib/env";
import { Unsure, UserError } from "../lib/errors";

export const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
export const CALENDAR = "https://www.googleapis.com/auth/calendar.readonly";
/** 초안 저장과 보내기 */
export const GMAIL_WRITE = "https://www.googleapis.com/auth/gmail.compose";
export const CALENDAR_WRITE = "https://www.googleapis.com/auth/calendar.events";

const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** 구글이 연결을 더 이상 인정하지 않는다. 다시 연결해야 한다. */
export class ConnectionExpired extends Error {}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  error?: string;
}

export function googleReady(env: Env): boolean {
  return !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET;
}

export function consentUrl(env: Env, input: { redirectUri: string; state: string; challenge: string }): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: input.redirectUri,
    response_type: "code",
    scope: ["openid", "email", GMAIL, CALENDAR, GMAIL_WRITE, CALENDAR_WRITE].join(" "),
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    access_type: "offline",
    // 매번 동의를 받아야 refresh_token이 빠지지 않고 온다.
    prompt: "consent",
  }).toString();
  return url.toString();
}

async function token(env: Env, fields: Record<string, string>): Promise<TokenResponse> {
  const ask = (ms: number) => fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, ...fields }),
    signal: AbortSignal.timeout(ms),
  }).catch(() => null);
  // 보통 1초 안에 답한다. 가끔 답이 없을 때는 10초를 다 기다리지 않고 다시 묻는다. 처음 연결할 때의 코드는 한 번만 쓸 수 있어 다시 보내지 않는다.
  const response = fields.grant_type === "refresh_token" ? await ask(3_000) ?? await ask(7_000) : await ask(10_000);
  if (response?.ok) return response.json();
  const error = response ? ((await response.json().catch(() => ({}))) as TokenResponse).error : "network";
  console.error("google token", response?.status, error);
  if (error === "invalid_grant") throw new ConnectionExpired();
  if (error === "invalid_client") throw new UserError("구글이 클라이언트 보안 비밀번호를 거절했습니다. Cloudflare의 GOOGLE_CLIENT_SECRET을 확인해 주세요.", 502);
  throw new UserError("구글이 응답하지 않습니다. 잠시 후 다시 해 주세요.", 502);
}

export async function exchangeCode(env: Env, input: { code: string; verifier: string; redirectUri: string }) {
  const tokens = await token(env, {
    grant_type: "authorization_code", code: input.code, code_verifier: input.verifier, redirect_uri: input.redirectUri,
  });
  if (!tokens.refresh_token || !tokens.id_token) throw new UserError("구글이 연결 정보를 다 주지 않았습니다. 다시 연결해 주세요.", 502);
  // 구글에서 TLS로 직접 받은 토큰이라 서명은 다시 확인하지 않는다.
  const { email } = decodeJwt(tokens.id_token);
  return { ...access(tokens), refresh: tokens.refresh_token, account: String(email ?? "Google"), scopes: (tokens.scope ?? "").split(" ") };
}

export async function refreshAccess(env: Env, refresh: string) {
  return access(await token(env, { grant_type: "refresh_token", refresh_token: refresh }));
}

const access = (tokens: TokenResponse) => ({
  access: tokens.access_token,
  accessUntil: Date.now() + tokens.expires_in * 1000,
});

export async function revoke(refresh: string): Promise<boolean> {
  const response = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST", body: new URLSearchParams({ token: refresh }), signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return !!response?.ok;
}

function fail(status: number, detail: string): UserError {
  console.error("google api", status, detail.slice(0, 300));
  if (detail.includes("accessNotConfigured") || detail.includes("SERVICE_DISABLED")) {
    return new UserError("구글 프로젝트에서 이 API가 꺼져 있습니다. Google Cloud 콘솔에서 Gmail API와 Google Calendar API를 켜 주세요.", 502);
  }
  if (status === 412) return new UserError("카드를 만든 뒤에 내용이 바뀌어 실행하지 않았습니다. 다시 부탁해 주세요.");
  if (status === 404) return new UserError("구글에서 찾을 수 없습니다.", 404);
  if (status === 401) return new UserError("구글이 연결을 거절했습니다. 설정에서 다시 연결해 주세요.", 502);
  if (status === 403 || status === 429) return new UserError("구글이 요청을 거절했습니다. 권한이 없거나 요청이 너무 잦습니다.", 502);
  return new UserError("구글이 응답하지 않습니다. 잠시 후 다시 해 주세요.", 502);
}

export async function googleGet<T>(accessToken: string, path: string): Promise<T> {
  const response = await fetch(`https://www.googleapis.com${path}`, {
    headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw fail(response.status, await response.text());
  return response.json();
}

/** 쓰기 요청. 거절된 것이 분명하면 UserError, 처리됐을 수도 있으면 Unsure를 던진다. 다시 보내지 않는다. */
export async function googleWrite<T>(
  accessToken: string, method: "POST" | "PATCH", path: string, body: object, headers: Record<string, string> = {},
): Promise<T> {
  try {
    const response = await fetch(`https://www.googleapis.com${path}`, {
      method, headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
    });
    if (response.ok) return (await response.json()) as T;
    // 409는 같은 번호가 이미 있다는 뜻이라, 먼저 보낸 것이 처리됐을 수 있다.
    if (response.status < 500 && response.status !== 409) throw fail(response.status, await response.text());
    throw new Unsure(`google ${response.status}`);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new Unsure("google", { cause: error });
  }
}

/**
 * 여러 읽기를 외부 호출 한 번으로 묶는다. 무료 요금제의 호출 50번 한도를 아낀다.
 * 결과는 요청한 순서대로이고, 실패한 것은 null이다.
 */
export async function googleBatch<T>(accessToken: string, api: "gmail/v1" | "calendar/v3", paths: string[], onFail?: (index: number, status: number) => void): Promise<(T | null)[]> {
  if (!paths.length) return [];
  const boundary = `madi_${crypto.randomUUID()}`;
  const parts = paths.map((path, i) =>
    `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <${i}>\r\n\r\nGET ${path}\r\n\r\n`);
  const response = await fetch(`https://www.googleapis.com/batch/${api}`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": `multipart/mixed; boundary=${boundary}` },
    body: `${parts.join("")}--${boundary}--`,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw fail(response.status, text);
  const found = response.headers.get("content-type")?.match(/boundary="?([^";]+)"?/)?.[1];
  if (!found) throw new Error("google batch: no boundary");
  const results = text.split(`--${found}`).slice(1, -1).map((part) => {
    const status = Number(part.match(/HTTP\/[\d.]+ (\d{3})/)?.[1]);
    const json = part.slice(part.indexOf("{"), part.lastIndexOf("}") + 1);
    return { status, json };
  });
  if (results.length !== paths.length) throw new Error(`google batch: ${results.length} of ${paths.length}`);
  results.forEach((r, i) => r.status >= 400 && onFail?.(i, r.status));
  if (!onFail && results.every((r) => r.status >= 400)) throw fail(results[0]!.status, results[0]!.json);
  return results.map((r) => (r.status < 400 ? (JSON.parse(r.json) as T) : null));
}
