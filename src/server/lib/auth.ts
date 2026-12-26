import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import type { App, Env, Session } from "./env";
import { UserError } from "./errors";
import { askPasskeys, passkeyState } from "./passkeys";

const ACCESS = "__Host-madi_access";
const REFRESH = "__Host-madi_refresh";
// 쓸 때마다 다시 늘어난다. 기기를 잃어버리면 Supabase에서 세션을 지워 끊는다.
const REFRESH_DAYS = 365;
/** 대화 한 번이 도는 동안 만료되지 않도록 미리 갱신한다. */
const MIN_LIFETIME_SECONDS = 300;

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

let jwks: { url: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

function keySet(env: Env) {
  const url = `${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`;
  if (jwks?.url !== url) jwks = { url, keys: createRemoteJWKSet(new URL(url)) };
  return jwks.keys;
}

async function requestTokens(env: Env, grant: string, body: object): Promise<TokenResponse | null> {
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=${grant}`, {
    method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) return response.json();
  if (response.status === 429) throw new UserError("시도가 너무 잦습니다. 잠시 후 다시 해 주세요.", 429);
  if (response.status >= 500) throw new UserError("로그인 서버가 응답하지 않습니다.", 503);
  return null;
}

/** 토큰은 HttpOnly 쿠키에만 둔다. 화면의 스크립트는 읽을 수 없다. */
function storeTokens(c: Context, tokens: TokenResponse) {
  const options = { path: "/", secure: true, httpOnly: true, sameSite: "Strict" } as const;
  setCookie(c, ACCESS, tokens.access_token, { ...options, maxAge: tokens.expires_in });
  setCookie(c, REFRESH, tokens.refresh_token, { ...options, maxAge: REFRESH_DAYS * 86400 });
}

export async function login(c: Context<App>, email: string, password: string) {
  const tokens = await requestTokens(c.env, "password", { email, password });
  if (!tokens) throw new UserError("이메일이나 비밀번호가 맞지 않습니다.", 401);
  await enterUnlessLocked(c, tokens);
}

/** 메일 링크로 들어온다. 비밀번호를 잊었을 때 기기를 등록하러 들어오는 길이고, 등록이 끝나면 함께 막힌다. */
export async function loginWithLink(c: Context<App>, link: { access_token: string; refresh_token: string }) {
  const current = await verify(c.env, link.access_token);
  if (!current) throw new UserError("링크를 쓸 수 없습니다. 새 링크를 받아 주세요.", 401);
  await enterUnlessLocked(c, { ...link, expires_in: Math.floor(current.exp - Date.now() / 1000) });
}

/** 등록한 기기로만 들어오기로 했으면 다른 길로 만든 세션은 지운다. 확인하지 못해도 막는다. */
async function enterUnlessLocked(c: Context<App>, tokens: TokenResponse) {
  const state = await passkeyState(c.env, tokens.access_token).catch(() => null);
  if (!state || state.only) {
    await endSessions(c.env, tokens.access_token, "local");
    throw new UserError(state ? "등록한 기기로만 로그인할 수 있습니다." : "로그인 서버가 응답하지 않습니다.", state ? 403 : 503);
  }
  storeTokens(c, tokens);
}

/** 기기로 로그인한다. 이미 로그인한 채로 확인만 할 때도 쓰므로 그때의 세션은 새것으로 바꾼다. */
export async function loginWithPasskey(c: Context<App>, answer: { challenge_id: string; credential: object }) {
  const before = getCookie(c, ACCESS);
  const tokens = (await (await askPasskeys(c.env, "POST", "/authentication/verify", undefined, answer)).json()) as TokenResponse;
  storeTokens(c, tokens);
  if (before) await endSessions(c.env, before, "local");
}

async function endSessions(env: Env, token: string, scope: "local" | "others"): Promise<boolean> {
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/logout?scope=${scope}`, {
    method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  return !!response?.ok;
}

/** 잃어버린 기기를 끊는다. 이미 받은 접근 토큰은 길어야 한 시간 뒤에 끝난다. */
export async function logoutOthers(env: Env, session: Session) {
  if (!(await endSessions(env, session.accessToken, "others"))) throw new UserError("다른 기기를 로그아웃하지 못했습니다. 잠시 후 다시 해 주세요.", 502);
}

export async function logout(c: Context<App>) {
  const token = getCookie(c, ACCESS);
  if (token) await endSessions(c.env, token, "local");
  for (const name of [ACCESS, REFRESH]) deleteCookie(c, name, { path: "/", secure: true });
}

/** 공유 비밀로 서명하는 프로젝트에는 공개 키가 없다. 직접 풀지 않고 Supabase에 확인을 맡긴다. */
async function askSupabase(env: Env, token: string) {
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("token rejected");
  const user = (await response.json()) as { id?: string };
  const payload = decodeJwt(token);
  if (payload.sub !== user.id || payload.iss !== `${env.SUPABASE_URL}/auth/v1`
    || payload.aud !== "authenticated" || payload.role !== "authenticated") throw new Error("token mismatch");
  return { payload };
}

async function verify(env: Env, token: string): Promise<{ userId: string; exp: number } | null> {
  try {
    const { payload } = decodeProtectedHeader(token).alg === "HS256"
      ? await askSupabase(env, token)
      : await jwtVerify(token, keySet(env), {
          issuer: `${env.SUPABASE_URL}/auth/v1`,
          audience: "authenticated",
          algorithms: ["ES256", "RS256"],
        });
    return payload.sub && payload.exp ? { userId: payload.sub, exp: payload.exp } : null;
  } catch {
    return null;
  }
}

export async function requireSession(c: Context<App>): Promise<Session> {
  const token = getCookie(c, ACCESS);
  const current = token ? await verify(c.env, token) : null;
  if (token && current && current.exp - Date.now() / 1000 > MIN_LIFETIME_SECONDS) {
    return { userId: current.userId, accessToken: token };
  }

  const refresh = getCookie(c, REFRESH);
  const tokens = refresh ? await requestTokens(c.env, "refresh_token", { refresh_token: refresh }) : null;
  const renewed = tokens && (await verify(c.env, tokens.access_token));
  if (!tokens || !renewed) throw new UserError("로그인이 필요합니다.", 401);
  storeTokens(c, tokens);
  return { userId: renewed.userId, accessToken: tokens.access_token };
}
