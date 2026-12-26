export interface Env {
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY: string;
  MASTER_KEY: string;
}

export interface Session {
  userId: string;
  accessToken: string;
}

export type App = { Bindings: Env; Variables: { session: Session } };
