export interface Env {
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY: string;
  MASTER_KEY: string;
  /** 암호화 키를 바꿀 때만 넣는다. 있으면 새로 저장하는 것은 이 키로 잠근다. */
  MASTER_KEY_2?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Cloudflare가 돌리는 AI. 받아쓰기에만 쓴다. */
  AI?: { run(model: string, input: object): Promise<unknown> };
  VOICE_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  LOGIN_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

/** 빠진 설정이 있으면 이름을 알려 준다. 값은 드러내지 않는다. */
export function missingSettings(env: Env): string[] {
  const names = ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "MASTER_KEY"] as const;
  return names.filter((name) => !env[name]);
}

export interface Session {
  userId: string;
  accessToken: string;
}

export type App = { Bindings: Env; Variables: { session: Session } };
