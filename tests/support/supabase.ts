import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import type pg from "pg";

export const URL_BASE = "https://test.supabase.co";
export const PUBLISHABLE = "sb_publishable_test";
export const SECRET = "sb_secret_test";

const OPERATORS: Record<string, string> = { eq: "=", neq: "<>", gt: ">", lt: "<" };
const ident = (name: string) => {
  if (!/^[a-z_]+$/.test(name)) throw new Error(`bad identifier ${name}`);
  return `"${name}"`;
};

/** 앱이 쓰는 만큼의 Supabase Auth와 데이터 API. 쿼리는 실제 Postgres에서 해당 역할로 돌아 RLS가 진짜로 걸린다. */
export async function fakeSupabase(pool: pg.Pool, account: { id: string; email: string; password: string }) {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "ES256", use: "sig" };
  const sharedSecret = crypto.getRandomValues(new Uint8Array(32));
  let refresh = 0;
  const logouts: string[] = [];

  const sign = (sub: string, seconds: number) =>
    new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "ES256", kid: "test" }).setSubject(sub)
      .setIssuer(`${URL_BASE}/auth/v1`).setAudience("authenticated").setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + seconds).sign(privateKey);

  const signShared = (sub: string, key = sharedSecret, role = "authenticated") =>
    new SignJWT({ role }).setIssuer(`${URL_BASE}/auth/v1`).setProtectedHeader({ alg: "HS256" }).setSubject(sub)
      .setAudience("authenticated").setExpirationTime("1h").sign(key);

  async function auth(request: Request, url: URL): Promise<Response> {
    if (url.pathname.endsWith("/jwks.json")) return Response.json({ keys: [jwk] });
    if (url.pathname.endsWith("/logout")) {
      logouts.push(url.searchParams.get("scope")!);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/user")) {
      const token = request.headers.get("authorization")!.replace("Bearer ", "");
      const valid = await jwtVerify(token, sharedSecret).then(() => true, () => false);
      return Response.json({ id: account.id }, { status: valid ? 200 : 403 });
    }
    if (url.pathname.includes("/passkeys")) return passkey(request, url.pathname.split("/passkeys")[1]!);
    const body = (await request.json()) as Record<string, string>;
    const ok = url.searchParams.get("grant_type") === "password"
      ? body.email === account.email && body.password === account.password
      : body.refresh_token === `refresh-${refresh}`;
    if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return session();
  }

  const session = async () =>
    Response.json({ access_token: await sign(account.id, 3600), refresh_token: `refresh-${++refresh}`, expires_in: 3600 });

  /** 서명은 확인하지 않는다. 등록한 적 있는 id인지만 본다. */
  const passkeys = { mode: "off" as "off" | "on" | "broken", list: [] as { id: string; credential: string; created_at: string; last_used_at: string | null }[] };
  const CHALLENGE = "00000000-0000-4000-8000-0000000000cc";
  async function passkey(request: Request, path: string): Promise<Response> {
    const refuse = (error_code: string, status = 400) => Response.json({ error_code }, { status });
    if (passkeys.mode === "off") return refuse("passkey_disabled", 404);
    if (passkeys.mode === "broken") return refuse("unexpected_failure", 500);
    if (!path.startsWith("/authentication") && !request.headers.get("authorization")) return refuse("no_authorization", 401);
    if (request.method === "GET") return Response.json(passkeys.list.map(({ credential: _, ...rest }) => rest));
    if (request.method === "DELETE") {
      passkeys.list = passkeys.list.filter((p) => p.id !== path.slice(1));
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/options")) return Response.json({ challenge_id: CHALLENGE, options: path.startsWith("/registration") ? {
      challenge: "AAAA", rp: { id: "localhost", name: "마디" }, user: { id: "AQID", name: account.email, displayName: account.email },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      excludeCredentials: passkeys.list.map((p) => ({ type: "public-key", id: p.credential })),
    } : { challenge: "AAAA", rpId: "localhost", userVerification: "preferred" }, expires_at: 0 });
    const { challenge_id, credential } = (await request.json()) as { challenge_id: string; credential: { id: string } };
    if (challenge_id !== CHALLENGE) return refuse("webauthn_challenge_not_found");
    const known = passkeys.list.find((p) => p.credential === credential.id);
    if (path === "/registration/verify") {
      if (known) return refuse("webauthn_credential_exists");
      passkeys.list.push({ id: crypto.randomUUID(), credential: credential.id, created_at: new Date(Date.now() - 1000).toISOString(), last_used_at: null });
      return Response.json({});
    }
    if (!known) return refuse("webauthn_credential_not_found");
    known.last_used_at = new Date().toISOString();
    return session();
  }

  async function rest(request: Request, url: URL): Promise<Response> {
    const key = request.headers.get("apikey");
    const token = request.headers.get("authorization")?.replace("Bearer ", "");
    const role = key === SECRET ? "service_role" : token ? "authenticated" : "anon";
    const claims = token ? atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")) : "";
    const values: unknown[] = [];
    const bind = (v: unknown) => `$${values.push(v)}`;
    const target = url.pathname.replace("/rest/v1/", "");
    const query = Object.fromEntries(url.searchParams);
    const body = request.method === "GET" || request.method === "DELETE" ? {} : ((await request.json()) as Record<string, unknown>);
    const { select, order, limit, on_conflict, ...filters } = query;
    const where = Object.entries(filters).map(([column, filter]) => {
      const [, op, value] = filter.match(/^([a-z]+)\.(.*)$/s)!;
      if (filter === "is.null" || filter === "not.is.null") return `${ident(column)} is ${filter === "is.null" ? "" : "not "}null`;
      if (op === "in") return `${ident(column)} = any(${bind(value!.slice(1, -1).split(","))})`;
      return `${ident(column)} ${OPERATORS[op!]} ${bind(value)}`;
    });
    const tail = where.length ? ` where ${where.join(" and ")}` : "";

    let sql: string;
    if (target.startsWith("rpc/")) {
      sql = `select * from public.${ident(target.slice(4))}(${Object.entries(body).map(([k, v]) => `${ident(k)} => ${bind(v)}`)})`;
    } else {
      const table = `public.${ident(target)}`;
      // jsonb_populate_record로 넣으면 배열과 jsonb도 PostgREST처럼 변환된다.
      const many = Array.isArray(body);
      const columns = Object.keys(many ? body[0] : body).map(ident);
      const source = () => `jsonb_populate_record${many ? "set" : ""}(null::${table}, ${bind(JSON.stringify(body))}::jsonb)`;
      if (request.method === "GET") {
        sql = `select ${select ? select.split(",").map(ident) : "*"} from ${table}${tail}`
          + (order ? ` order by ${order.split(".").map((p, i) => (i ? p : ident(p))).join(" ")}` : "")
          + (limit ? ` limit ${Number(limit)}` : "");
      } else if (request.method === "POST") {
        sql = `insert into ${table} (${columns}) select ${columns} from ${source()}`
          + (on_conflict ? ` on conflict (${on_conflict.split(",").map(ident)}) do update set ${columns.map((c) => `${c} = excluded.${c}`)}` : "")
          + " returning *";
      } else if (request.method === "PATCH") {
        sql = `update ${table} set (${columns}) = (select ${columns.map((c) => `s.${c}`)} from ${source()} s)`.replace(
          /set \((".*?")\) = \(select (.*?) from/, columns.length === 1 ? "set $1 = (select $2 from" : "set ($1) = (select $2 from") + `${tail} returning *`;
      } else {
        sql = `delete from ${table}${tail} returning *`;
      }
    }

    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
      await client.query(`set local role ${role}`);
      const { rows } = await client.query(sql, values);
      await client.query("commit");
      // PostgREST는 값 하나를 돌려주는 함수의 결과를 줄로 감싸지 않는다.
      const name = target.startsWith("rpc/") ? target.slice(4) : null;
      if (name && rows.length === 1 && Object.keys(rows[0]).join() === name) return Response.json(rows[0][name]);
      return Response.json(rows);
    } catch (error) {
      await client.query("rollback");
      return Response.json({ message: String(error) }, { status: 403 });
    } finally {
      client.release();
    }
  }

  return {
    sign,
    logouts,
    passkeys,
    signShared,
    handle(request: Request): Promise<Response> {
      const url = new URL(request.url);
      return url.pathname.startsWith("/auth/") ? auth(request, url) : rest(request, url);
    },
  };
}
