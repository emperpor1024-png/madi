import { afterAll, beforeAll, expect, test } from "vitest";
import { startPostgres } from "./support/postgres";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const TABLES = ["chats", "messages", "notes", "memories", "approvals", "runs", "secrets", "connections", "oauth_transactions", "settings", "jobs", "alerts", "push_subscriptions", "push_keys", "ai_days", "chores", "todos"];
/** 서버 키만 접근하는 표 */
const SERVER_ONLY = ["secrets", "connections", "oauth_transactions", "alerts", "push_subscriptions", "push_keys", "ai_days", "chores"];
let db: Awaited<ReturnType<typeof startPostgres>>;

async function as(role: string, sub: string | null, sql: string, values: unknown[] = []) {
  const client = await db.pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('request.jwt.claims', $1, true)", [sub ? JSON.stringify({ sub }) : ""]);
    await client.query(`set local role ${role}`);
    const result = await client.query(sql, values);
    await client.query("commit");
    return result.rows;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  db = await startPostgres();
  // 가입 차단을 잠시 끄고 두 번째 사람을 만들어, 막히는지 확인할 상대로 쓴다.
  await db.pool.query("alter table auth.users disable trigger only_one_owner");
  await db.pool.query("insert into auth.users values ($1, 'a'), ($2, 'b')", [A, B]);
  await db.pool.query("alter table auth.users enable trigger only_one_owner");
  const [chat] = (await db.pool.query("insert into chats (user_id, title) values ($1, 'a') returning id", [A])).rows;
  await db.pool.query("insert into messages (user_id, chat_id, role, content) values ($1, $2, 'user', 'hi')", [A, chat.id]);
  await db.pool.query("insert into notes (user_id, content) values ($1, '치과 예약은 1월 9일 3시')", [A]);
  await db.pool.query("insert into memories (user_id, kind, key, value) values ($1, 'preference', '답 길이', '세 줄'), ($1, 'value', '회사 주소', '성수동')", [A]);
  await db.pool.query("insert into approvals (user_id, chat_id, tool, args, preview) values ($1, $2, 't', '{}', '{}')", [A, chat.id]);
  await db.pool.query("insert into todos (user_id, title) values ($1, 'a')", [A]);
  await db.pool.query("insert into runs (user_id, tool) values ($1, 't')", [A]);
  await db.pool.query("insert into secrets (user_id, provider, ciphertext, iv) values ($1, 'groq', 'x', 'y')", [A]);
  await db.pool.query("insert into jobs (user_id, kind, title, detail, every_minutes, next_run_at) values ($1, 'mail', 'a', 'a', 15, now())", [A]);
  await db.pool.query("insert into settings (user_id) values ($1)", [A]);
}, 60_000);
afterAll(() => db.stop());

test("public의 모든 테이블에 RLS가 켜져 있다", async () => {
  const { rows } = await db.pool.query(
    "select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'");
  expect(rows.map((r) => r.relname).sort()).toEqual([...TABLES].sort());
  expect(rows.every((r) => r.relrowsecurity)).toBe(true);
});

test.each(TABLES)("로그인하지 않으면 %s를 읽을 수 없다", async (table) => {
  await expect(as("anon", null, `select * from ${table}`)).rejects.toThrow(/permission denied/);
});

test.each(TABLES.filter((t) => !SERVER_ONLY.includes(t)))("다른 사람의 %s는 보이지 않는다", async (table) => {
  expect(await as("authenticated", B, `select * from ${table}`)).toHaveLength(0);
  expect((await as("authenticated", A, `select * from ${table}`)).length).toBeGreaterThan(0);
});

test.each(SERVER_ONLY)("%s는 본인 계정으로도 읽을 수 없다", async (table) => {
  await expect(as("authenticated", A, `select * from ${table}`)).rejects.toThrow(/permission denied/);
});

test("승인 상태와 실행 기록은 본인 계정으로도 바꿀 수 없다", async () => {
  await expect(as("authenticated", A, "update approvals set status = 'approved'")).rejects.toThrow(/permission denied/);
  await expect(as("authenticated", A, "update runs set status = 'succeeded'")).rejects.toThrow(/permission denied/);
});

test("다른 사람 이름으로 쓰거나 남의 대화에 끼어들 수 없다", async () => {
  await expect(as("authenticated", B, "insert into notes (user_id, content) values ($1, 'x')", [A])).rejects.toThrow(/row-level security/);
  const { rows: [chat] } = await db.pool.query("select id from chats");
  await expect(as("authenticated", B, "insert into messages (chat_id, role, content) values ($1, 'user', 'x')", [chat.id]))
    .rejects.toThrow(/foreign key/);
});

test("자동 작업의 처리 상태와 커서는 본인도 바꿀 수 없고, 남의 이름으로 만들 수 없다", async () => {
  for (const sql of ["update jobs set state = '{}'", "update jobs set checked_until = now()", "update jobs set last_status = 'same'", "update jobs set detail = 'x'"]) {
    await expect(as("authenticated", A, sql), sql).rejects.toThrow(/permission denied/);
  }
  await expect(as("authenticated", B, "insert into jobs (user_id, kind, title, detail, every_minutes, next_run_at) values ($1, 'brief', 'a', 'a', 15, now())", [A])).rejects.toThrow(/permission denied/);
  await expect(as("authenticated", A, "select public.use_ai_run($1, 100)", [A])).rejects.toThrow(/permission denied/);
});

test("첫 계정 뒤의 가입은 거부한다", async () => {
  await expect(as("supabase_auth_admin", null, "insert into auth.users values (gen_random_uuid(), 'c')")).rejects.toThrow(/signups are closed/);
});

test("조사가 붙어도 메모를 찾고, 관련 없는 말에는 찾지 않는다", async () => {
  expect(await as("authenticated", A, "select * from search_notes('치과 언제야')")).toHaveLength(1);
  expect(await as("authenticated", A, "select * from search_notes('비행기 표')")).toHaveLength(0);
});

test("기억은 취향은 늘, 나머지는 관련 있을 때만 꺼낸다", async () => {
  const keys = async (q: string) => (await as("authenticated", A, "select key from relevant_memories($1)", [q])).map((r) => r.key);
  expect(await keys("오늘 뭐 먹지")).toEqual(["답 길이"]);
  expect(await keys("회사 주소로 택배 보내려고")).toEqual(["답 길이", "회사 주소"]);
});
