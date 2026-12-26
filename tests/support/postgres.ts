import { execFileSync } from "node:child_process";
import { chownSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

// PostgREST처럼 날짜를 글자 그대로 돌려준다.
pg.types.setTypeParser(1082, (value) => value);
// bigint도 PostgREST처럼 숫자로 돌려준다.
pg.types.setTypeParser(20, Number);

const BIN = process.env.PG_BIN ?? "/usr/lib/postgresql/16/bin";

/** Supabase가 미리 만들어 두는 역할과 auth 스키마 중 마이그레이션이 쓰는 부분 */
const SUPABASE_STUB = `
create role anon nologin; create role authenticated nologin;
create role service_role nologin bypassrls; create role supabase_auth_admin nologin;
create schema auth; grant usage on schema auth to anon, authenticated, service_role, supabase_auth_admin;
create table auth.users (id uuid primary key, email text);
grant select, insert on auth.users to supabase_auth_admin;
create function auth.uid() returns uuid language sql stable as
  $$ select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $$;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

/** 버릴 Postgres를 띄우고 실제 마이그레이션을 적용한다. */
export async function startPostgres() {
  const dir = mkdtempSync(join(tmpdir(), "madi-pg-"));
  const root = process.getuid?.() === 0;
  if (root) {
    const uid = Number(execFileSync("id", ["-u", "postgres"]));
    chownSync(dir, uid, uid);
  }
  const run = (bin: string, args: string[]) => {
    const command = [join(BIN, bin), ...args];
    if (root) execFileSync("runuser", ["-u", "postgres", "--", ...command], { stdio: "ignore", cwd: "/" });
    else execFileSync(command[0]!, command.slice(1), { stdio: "ignore" });
  };
  const data = join(dir, "data");
  run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C.UTF-8"]);
  run("pg_ctl", ["-D", data, "-w", "-l", join(dir, "log"), "-o", `-c listen_addresses= -k ${dir}`, "start"]);

  const pool = new pg.Pool({ host: dir, user: "postgres", database: "postgres" });
  await pool.query(SUPABASE_STUB);
  for (const file of readdirSync("supabase/migrations").sort()) {
    await pool.query(readFileSync(join("supabase/migrations", file), "utf8"));
  }
  return {
    pool,
    async stop() {
      await pool.end();
      run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
