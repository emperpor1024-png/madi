import type { Env } from "./env";

type Query = Record<string, string | number>;

/** Supabase 데이터 API(PostgREST)를 부르는 얇은 클라이언트. */
export class Db {
  private constructor(
    private readonly base: string,
    private readonly headers: Record<string, string>,
    private readonly owner?: string,
  ) {}

  /** 사용자 권한. RLS가 적용된다. */
  static asUser(env: Env, accessToken: string): Db {
    return new Db(`${env.SUPABASE_URL}/rest/v1`, {
      apikey: env.SUPABASE_PUBLISHABLE_KEY,
      authorization: `Bearer ${accessToken}`,
    });
  }

  /** 서버 권한. RLS를 건너뛰므로 모든 호출에 user_id 조건을 직접 넣어야 한다. */
  static asServer(env: Env): Db {
    return new Db(`${env.SUPABASE_URL}/rest/v1`, { apikey: env.SUPABASE_SECRET_KEY });
  }

  /** 로그인 없이 예약된 일을 할 때. 서버 키를 쓰지만 모든 호출이 한 사람의 행으로 묶인다. */
  static asOwner(env: Env, userId: string): Db {
    return new Db(`${env.SUPABASE_URL}/rest/v1`, { apikey: env.SUPABASE_SECRET_KEY }, userId);
  }

  select<T>(table: string, query: Query = {}): Promise<T[]> {
    return this.send("GET", table, query);
  }

  async insert<T>(table: string, row: object, upsertOn?: string): Promise<T> {
    const rows = await this.send<T[]>("POST", table, upsertOn ? { on_conflict: upsertOn } : {}, row,
      upsertOn ? "return=representation,resolution=merge-duplicates" : "return=representation");
    return rows[0]!;
  }

  /** 한 번의 요청으로 모두 넣거나 하나도 넣지 않는다. */
  insertAll(table: string, rows: object[]): Promise<unknown[]> {
    if (this.owner) throw new Error("insertAll is not scoped to an owner");
    return this.send("POST", table, {}, rows, "return=representation");
  }

  update<T>(table: string, query: Query, patch: object): Promise<T[]> {
    return this.send("PATCH", table, query, patch, "return=representation");
  }

  delete<T>(table: string, query: Query): Promise<T[]> {
    return this.send("DELETE", table, query, undefined, "return=representation");
  }

  /** 줄을 돌려주는 함수 */
  rpc<T>(name: string, args: object): Promise<T[]> {
    return this.call(name, args);
  }

  /** 값 하나를 돌려주는 함수 */
  call<T>(name: string, args: object): Promise<T> {
    return this.send("POST", `rpc/${name}`, {}, args);
  }

  private async send<T>(method: string, path: string, query: Query, body?: object, prefer?: string): Promise<T> {
    const url = new URL(`${this.base}/${path}`);
    if (this.owner) {
      if (path.startsWith("rpc/")) throw new Error("rpc is not scoped to an owner");
      if (method === "POST") body = { ...body, user_id: this.owner };
      else query = { ...query, user_id: `eq.${this.owner}` };
    }
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const response = await fetch(url, {
      method,
      headers: {
        ...this.headers,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(prefer ? { prefer } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      // details에는 저장하려던 내용이 그대로 들어 있을 수 있어 로그에 넘기지 않는다.
      const { code, message } = (await response.json().catch(() => ({}))) as { code?: string; message?: string };
      throw new Error(`db ${method} ${path} ${response.status}: ${code ?? ""} ${message?.slice(0, 200) ?? ""}`);
    }
    return response.json();
  }
}
