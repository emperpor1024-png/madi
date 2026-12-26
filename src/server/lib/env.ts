export interface Env {
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY: string;
  MASTER_KEY: string;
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
