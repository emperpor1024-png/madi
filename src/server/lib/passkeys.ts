import type { PasskeyState } from "../../shared/types";
import type { Env } from "./env";
import { UserError } from "./errors";

/** Supabase가 만든 질문. 내용은 그대로 브라우저에 넘긴다. */
export interface Challenge {
  challenge_id: string;
  options: object;
}

interface Passkey {
  id: string;
  friendly_name?: string;
  created_at: string;
  last_used_at?: string | null;
}

class PasskeysOff extends UserError {
  constructor() {
    super("기기로 로그인하기가 아직 켜지지 않았습니다. Supabase의 Authentication > Passkeys에서 켜 주세요.", 503);
  }
}

const REASONS: Record<string, string> = {
  webauthn_credential_exists: "이미 등록한 기기입니다.",
  webauthn_credential_not_found: "등록한 기기가 아닙니다.",
  webauthn_challenge_not_found: "시간이 지났습니다. 다시 눌러 주세요.",
  webauthn_challenge_expired: "시간이 지났습니다. 다시 눌러 주세요.",
  webauthn_verification_failed: "기기를 확인하지 못했습니다. 다시 해 주세요.",
  too_many_passkeys: "등록한 기기가 너무 많습니다. 쓰지 않는 기기를 지워 주세요.",
};

/** 확인은 모두 Supabase가 한다. 여기서는 전하기만 한다. */
export async function askPasskeys(env: Env, method: string, path: string, token?: string, body?: object): Promise<Response> {
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/passkeys${path}`, {
    method,
    headers: {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) return response;
  const { error_code: code = "" } = (await response.json().catch(() => ({}))) as { error_code?: string };
  if (code === "passkey_disabled") throw new PasskeysOff();
  if (response.status === 429) throw new UserError("시도가 너무 잦습니다. 잠시 후 다시 해 주세요.", 429);
  console.warn("passkey", method, path.split("/")[1] ?? "", response.status, code);
  throw new UserError(REASONS[code] ?? "로그인 서버가 처리하지 못했습니다. 잠시 후 다시 해 주세요.", REASONS[code] ? 400 : 503);
}

/** 한 번이라도 그 기기로 로그인에 성공해야 비밀번호를 막는다. 등록만 하고 막으면 아무도 못 들어올 수 있다. */
const proven = (key: Passkey) => !!key.last_used_at && Date.parse(key.last_used_at) > Date.parse(key.created_at);

/** Supabase에서 이 기능을 끄면 비밀번호가 다시 열린다. 기기를 모두 잃어버렸을 때 들어오는 길이다. */
export async function passkeyState(env: Env, token: string): Promise<PasskeyState> {
  try {
    const keys = (await (await askPasskeys(env, "GET", "", token)).json()) as Passkey[];
    return {
      ready: true,
      only: keys.some(proven),
      devices: keys.map((key) => ({ id: key.id, name: key.friendly_name || "이름 없는 기기", created_at: key.created_at, proven: proven(key) })),
    };
  } catch (error) {
    if (error instanceof PasskeysOff) return { ready: false, only: false, devices: [] };
    throw error;
  }
}
