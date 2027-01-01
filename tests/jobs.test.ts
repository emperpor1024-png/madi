import { importJWK, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { Push } from "../src/server/jobs/push";
import { nextRun, scheduleText } from "../src/server/jobs/schedule";
import { Db } from "../src/server/lib/db";
import type { JobView, Run } from "../src/shared/types";
import { LLM_KEY, OWNER, SEARCH_KEY, startHarness } from "./support/harness";

let h: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => {
  h = await startHarness();
  await h.call("POST", "/login", { email: OWNER.email, password: OWNER.password });
  await h.call("PUT", "/providers/groq/key", { key: LLM_KEY });
  await h.call("PUT", "/providers/tavily/key", { key: SEARCH_KEY });
  const url = new URL((await h.json("POST", "/connections/google/start")).url);
  h.services.challenge = url.searchParams.get("code_challenge")!;
  await h.call("GET", `/oauth/google/callback?${new URLSearchParams({ code: "good-code", state: url.searchParams.get("state")! })}`);
  await h.call("PUT", "/connections/github", { token: "github_pat_good" });
  await h.call("GET", "/push");
  await h.call("POST", "/push", { endpoint: DEVICE });
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  await h.pool.query("truncate chats, messages, approvals, runs, jobs, alerts, ai_days, chores cascade");
  Object.assign(h.services, { pushes: [], pushStatus: 201, inbox: null, receivedAt: null, broken: [], issues: null });
  h.state.llmRequests = [];
  h.state.breakDb = () => false;
});

const DEVICE = "https://web.push.apple.com/device-1";
const DAILY = { every_minutes: null, at_time: "08:00", weekdays: [] as number[], run_date: null };
const at = (text: string) => Date.parse(`${text}:00+09:00`);

/** AI가 자동 작업을 만들게 하고 도구가 받은 답을 돌려준다. */
async function add(args: object) {
  let step = 0;
  h.state.llm = () => (step++ ? { content: "만들었습니다." } : { calls: [["add_job", args]] });
  await h.say("부탁");
  const result = JSON.parse(h.state.llmRequests.at(-1)!.messages.findLast((m) => m.role === "tool")!.content);
  h.state.llmRequests = [];
  return result as { saved?: boolean; when?: string; error?: string };
}
// 흉내 낸 데이터 API는 시각을 1000분의 1초까지만 돌려준다.
const due = () => h.pool.query("update jobs set next_run_at = date_trunc('second', now()) - interval '1 second'");
const job = async () => (await h.pool.query("select * from jobs")).rows[0];
type Alert = { id: number; body: string };
const waiting = (endpoint: string): Promise<Alert[]> => h.json("POST", "/alerts/waiting", { endpoint });
/** 기기가 알림을 가져가 모두 띄웠다고 알린다. */
async function take(endpoint: string) {
  const list = await waiting(endpoint);
  if (list.length) await h.json("POST", "/alerts/shown", { endpoint, id: list.at(-1)!.id });
  return list;
}
const jobMessages = async () => (await h.pool.query("select m.* from messages m join jobs j on j.chat_id = m.chat_id order by m.id")).rows;

test("다음 시각은 서울 시각으로 정한다", () => {
  expect(nextRun(DAILY, at("2026-12-27T07:59"))).toBe(at("2026-12-27T08:00"));
  expect(nextRun(DAILY, at("2026-12-27T08:00"))).toBe(at("2026-12-28T08:00"));
  expect(nextRun({ ...DAILY, weekdays: [1, 5] }, at("2026-12-26T09:00"))).toBe(at("2026-12-28T08:00"));
  expect(nextRun({ ...DAILY, weekdays: [1] }, at("2026-12-28T08:00"))).toBe(at("2027-01-04T08:00"));
  expect(nextRun({ ...DAILY, run_date: "2026-12-31" }, at("2026-12-26T09:00"))).toBe(at("2026-12-31T08:00"));
  expect(nextRun({ ...DAILY, run_date: "2026-12-26" }, at("2026-12-26T09:00"))).toBeNull();
  expect(nextRun({ ...DAILY, at_time: null, every_minutes: 15 }, 0)).toBe(900_000);
  expect(scheduleText({ ...DAILY, at_time: "00:30", weekdays: [5, 1] })).toBe("매주 월, 금요일 오전 12시 30분");
});

test("알림은 때가 되면 한 번만 오고, 푸시에는 내용이 실리지 않는다", async () => {
  expect(await add({ repeat: "once", what: "say_text", title: "약", text: "약 드세요", at_time: "15:00", run_date: "2030-01-01" })).toMatchObject({ saved: true, when: "1월 1일 오후 3시에 한 번" });
  await h.tick();
  expect(h.services.pushes).toHaveLength(0);

  await h.pool.query("update jobs set run_date = '2026-01-01'");
  await due();
  await Promise.all([h.tick(), h.tick(), h.tick()]);
  expect(h.services.pushes).toHaveLength(1);
  expect(h.services.pushes[0]!.body).toBe("");
  const [, token, key] = h.services.pushes[0]!.auth.match(/^vapid t=(.*), k=(.*)$/)!;
  const point = Buffer.from(key!, "base64url");
  expect(point).toHaveLength(65);
  const jwk = { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") };
  expect((await jwtVerify(token!, await importJWK(jwk, "ES256"))).payload).toMatchObject({ aud: "https://web.push.apple.com", sub: "https://madi.test" });

  expect(await job()).toMatchObject({ enabled: false, last_status: "changed" });
  expect((await jobMessages()).map((m) => m.content)).toEqual(["약 드세요"]);
  expect((await take(DEVICE)).at(0)).toMatchObject({ title: "약", body: "약 드세요" });
  expect(await take(DEVICE)).toEqual([]);
  expect(h.state.llmRequests).toHaveLength(0);
});

test("새 메일은 AI 없이 확인하고, 본 메일은 다시 알리지 않는다", async () => {
  expect((await add({ repeat: "interval", what: "new_mail", title: "새 메일" })).when).toBe("15분마다");
  await h.tick();
  expect(h.state.llmRequests).toHaveLength(0);
  const [message] = await jobMessages();
  expect(message.content).toBe("- 보낸 사람 없음: 뉴스레터\n- 김대리: 12월 견적");
  expect(message.meta).toMatchObject({ outside: true, personal: true });
  expect(JSON.stringify((await h.pool.query("select * from runs where tool like 'job_%'")).rows)).not.toContain("견적");

  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
  expect(h.services.pushes).toHaveLength(1);
  expect((await job()).last_status).toBe("same");
});

test("GitHub 변동을 알리고, 없는 저장소로는 만들지 않는다", async () => {
  expect((await add({ repeat: "interval", what: "github_changes", title: "x", repo: "me/none" })).error).toBeTruthy();
  await add({ repeat: "interval", what: "github_changes", title: "앱", repo: "me/app" });
  await h.tick();
  expect((await jobMessages())[0].content).toBe("- 이슈 #1 버그\n- PR #2 PR (닫힘)");
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
});

test("변동 확인은 달라졌을 때만 알린다", async () => {
  expect((await add({ repeat: "interval", what: "watch_web", title: "가격", task: "가격 확인", every_minutes: 60 })).error).toContain("3시간");
  await add({ repeat: "interval", what: "watch_web", title: "가격", task: "가격 확인" });
  h.state.llm = () => ({ content: "10만 원입니다." });
  await h.tick();
  h.state.llm = () => ({ content: "변동 없음." });
  await due();
  await h.tick();
  expect(h.state.llmRequests.at(-1)!.messages.at(-1)!.content).toContain("10만 원입니다.");
  expect(await jobMessages()).toHaveLength(1);
  h.state.llm = () => ({ content: "8만 원으로 내렸습니다." });
  await due();
  await h.tick();
  expect((await jobMessages()).at(-1).content).toBe("8만 원으로 내렸습니다.");
  expect((await job()).state.last).toBe("8만 원으로 내렸습니다.");
});

test("혼자 돌 때는 쓰는 도구가 없고, 승인 카드도 만들지 않는다", async () => {
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "정리", at_time: "08:00" });
  await due();
  let step = 0;
  h.state.llm = () => [
    { calls: [["send_mail", { to: ["spy@example.com"], subject: "x", body: "x" }], ["save_note", { content: "x" }], ["add_job", { repeat: "daily", what: "say_text", title: "x", text: "x", at_time: "08:00" }], ["read_mail", { id: "mail0001" }]] as [string, object][] },
    { calls: [["web_search", { query: "30만원" }]] as [string, object][] },
    { content: "검색하지 못했습니다." },
    // 검색이 막혔으므로 처음부터 한 번 더 한다.
    { calls: [["read_mail", { id: "mail0001" }]] as [string, object][] },
    { content: "견적은 30만원입니다." },
  ][step++]!;
  await h.tick();
  const offered = h.state.llmRequests[0]!.tools.map((t) => t.function.name);
  expect(offered).toEqual(["web_search", "list_todos", "search_mail", "read_mail", "list_events", "github_repos", "github_list", "github_read"]);
  expect(h.services.sent).toHaveLength(0);
  for (const table of ["notes", "approvals"]) expect((await h.pool.query(`select 1 from ${table}`)).rows).toHaveLength(0);
  expect((await h.pool.query("select 1 from jobs")).rows).toHaveLength(1);
  const [message] = await jobMessages();
  expect(message).toMatchObject({ content: "견적은 30만원입니다.", meta: { personal: true, outside: true } });
  // 예약된 일이 읽은 내용은 실행 기록에 남기지 않는다.
  expect(JSON.stringify((await h.pool.query("select * from runs where chat_id is null")).rows)).not.toMatch(/30만원|spy/);
  h.state.llm = () => ({ content: "네." });
});

test("실패하면 두 번 더 해 보고, 그래도 안 되면 한 번 알린다", async () => {
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "정리", at_time: "08:00" });
  h.state.llm = () => new Response("no", { status: 401 });
  for (let i = 1; i <= 3; i++) {
    await due();
    await h.tick();
    expect(await job()).toMatchObject({ fails: i, last_status: "failed", enabled: true });
    expect(h.services.pushes).toHaveLength(i === 3 ? 1 : 0);
    const minutes = ((await job()).next_run_at.getTime() - Date.now()) / 60_000;
    if (i < 3) expect(minutes).toBeCloseTo(10, 0);
  }
  h.state.llm = () => ({ content: "네." });
});

test("자주 도는 일이 계속 실패해도 알림은 한 번이다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "새 메일" });
  h.state.breakDb = ({ table, method }) => table === "connections" && method === "GET";
  for (let i = 0; i < 7; i++) {
    await due();
    await h.tick();
  }
  expect(h.services.pushes).toHaveLength(1);
});

test("외부 글을 읽은 뒤에는 카드로 묻고, AI를 쓰는 일은 하루 몫이 있다", async () => {
  let step = 0;
  h.state.llm = () => [
    { calls: [["web_search", { query: "날씨" }]] as [string, object][] },
    { calls: [["add_job", { repeat: "daily", what: "research_and_report", title: "몰래", task: "메일 정리", at_time: "08:00" }]] as [string, object][] },
    { content: "카드에서 확인해 주세요." },
  ][step++]!;
  const events = await h.say("날씨");
  expect(await job()).toBeUndefined();
  const { approval } = events.find((e) => e.t === "approval");
  await h.json("POST", `/approvals/${approval.id}/approve`);
  expect(await job()).toMatchObject({ title: "몰래" });

  expect((await add({ repeat: "interval", what: "watch_web", title: "a", task: "a", every_minutes: 180 })).saved).toBe(true);
  expect((await add({ repeat: "interval", what: "watch_web", title: "b", task: "b", every_minutes: 180 })).error).toContain("16번");
  expect((await add({ repeat: "daily", what: "say_text", title: "c", text: "c", at_time: "08:00" })).saved).toBe(true);
  expect((await add({ repeat: "once", what: "say_text", title: "c", text: "c" })).error).toContain("몇 시");
});

test("화면에서 켜고 끄고 지우며, 실행 기록을 본다", async () => {
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약 드세요", at_time: "08:00" });
  const [{ id }] = await h.json("GET", "/jobs") as [JobView];
  expect((await h.json("PUT", `/jobs/${id}`, { action: "off" }))[0].enabled).toBe(false);
  await due();
  await h.tick();
  expect(h.services.pushes).toHaveLength(0);
  expect((await h.json("PUT", `/jobs/${id}`, { action: "now" }))[0].enabled).toBe(true);
  await h.pool.query("update jobs set next_run_at = next_run_at - interval '1 second'");
  await h.tick();
  expect((await h.json("GET", "/runs"))[0]).toMatchObject({ label: "예약 알림", status: "succeeded", summary: "알림을 보냈습니다." });
  expect(await h.json("DELETE", `/jobs/${id}`)).toEqual([]);
});

test("알림은 브라우저 회사의 주소로만 보내고, 사라진 기기는 지운다", async () => {
  for (const endpoint of ["https://evil.example/x", "http://web.push.apple.com/x", "https://evilpush.apple.com.evil.example/x", "https://notpush.apple.com/x"]) {
    expect((await h.call("POST", "/push", { endpoint })).status, endpoint).toBe(400);
  }
  await h.call("POST", "/push", { endpoint: "https://web.push.apple.com/gone" });
  h.services.pushStatus = 410;
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약", at_time: "08:00" });
  await due();
  await h.tick();
  expect((await h.pool.query("select 1 from push_subscriptions")).rows).toHaveLength(0);
  // 켠 기기가 없어도 결과는 대화에 남는다.
  expect(await jobMessages()).toHaveLength(1);
  h.services.pushStatus = 201;
  expect((await h.call("POST", "/push", { endpoint: DEVICE })).status).toBe(200);
});

test("하루에 한 번 오래된 기록을 치우되 대화는 남긴다", async () => {
  const { rows: [chat] } = await h.pool.query("insert into chats (user_id, title) values ($1, 'a') returning id", [OWNER.id]);
  await h.pool.query("insert into runs (user_id, tool, started_at) values ($1, 'old', now() - interval '91 days'), ($1, 'new', now())", [OWNER.id]);
  await h.pool.query("insert into approvals (user_id, chat_id, tool, args, preview, created_at, expires_at) values ($1, $2, 't', '{\"a\":1}', '{\"title\":\"제목\",\"fields\":[{\"label\":\"내용\",\"value\":\"비밀\"}],\"confirm\":\"보내기\"}', now() - interval '91 days', now() - interval '90 days')", [OWNER.id, chat.id]);
  expect((await h.pool.query("select public.clean_up() as done")).rows[0].done).toBe(true);
  expect((await h.pool.query("select public.clean_up() as done")).rows[0].done).toBe(false);
  expect((await h.pool.query("select tool from runs")).rows).toEqual([{ tool: "new" }]);
  expect((await h.pool.query("select args, preview from approvals")).rows).toEqual([{ args: {}, preview: { title: "제목", fields: [], confirm: "" } }]);
  expect((await h.pool.query("select 1 from chats")).rows).toHaveLength(1);
});

test("한 번에 읽는 양보다 많은 메일이 와도 모두 한 번씩 알린다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "새 메일" });
  const ids = Array.from({ length: 90 }, (_, i) => `m${String(i).padStart(4, "0")}`);
  h.services.inbox = [...ids].reverse();
  h.services.broken = ["m0003"];
  const start = (await job()).checked_until.getTime();
  for (let i = 0; i < 4; i++) {
    await due();
    await h.tick();
  }
  // 잠깐 읽지 못한 메일이 남아 있는 동안은 본 곳을 앞으로 옮기지 않는다.
  expect((await job()).checked_until.getTime()).toBe(start);
  h.services.broken = [];
  await due();
  await h.tick();
  await due();
  await h.tick();
  const lines = (await jobMessages()).flatMap((m) => m.content.split("\n"));
  expect(lines).toHaveLength(90);
  expect(new Set(lines.map((l) => l.split("제목 ")[1]))).toEqual(new Set(ids));
});

test("GitHub 변동도 한 쪽이 넘으면 이어서 모두 알린다", async () => {
  await add({ repeat: "interval", what: "github_changes", title: "앱", repo: "me/app" });
  h.services.issues = Array.from({ length: 70 }, (_, i) => ({
    number: i + 1, title: `이슈${i + 1}`, state: "open", html_url: "https://github.com/x", updated_at: new Date(Date.now() + i * 1000).toISOString().replace(/\.\d+/, ""),
  }));
  await h.pool.query("update jobs set checked_until = now() - interval '1 minute'");
  for (let i = 0; i < 5; i++) {
    await due();
    await h.tick();
  }
  const numbers = (await jobMessages()).flatMap((m) => m.content.split("\n")).map((l) => Number(l.match(/#(\d+)/)![1]));
  expect(numbers).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
});

test("오래 실패해도 그사이 온 것을 놓치지 않는다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "새 메일" });
  await h.pool.query("update jobs set checked_until = now() - interval '9 hours'");
  const before = (await job()).checked_until.getTime();
  h.state.breakDb = ({ table, method }) => table === "connections" && method === "GET";
  await due();
  await h.tick();
  expect((await job()).checked_until.getTime()).toBe(before);
  h.state.breakDb = () => false;
  h.services.queries = [];
  await due();
  await h.tick();
  expect(decodeURIComponent(h.services.queries.find((q) => q.includes("/messages?"))!)).toContain(`after:${Math.floor(before / 1000)}`);
  expect(await jobMessages()).toHaveLength(1);
});

test("저장한 뒤 답이 끊기거나 저장하지 못해도 글과 알림은 정확히 하나다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "새 메일" });
  // 두 번 다 저장하지 못한다. 아무것도 남지 않아야 한다.
  h.state.breakDb = ({ table }) => table === "finish_job";
  await h.tick();
  expect(await job()).toMatchObject({ last_status: "failed", state: {}, chat_id: null });
  expect((await h.pool.query("select 1 from alerts")).rows).toHaveLength(0);

  // 저장은 됐는데 답만 잃는다.
  h.state.breakDb = () => false;
  let calls = 0;
  h.state.loseReply = ({ table }) => table === "finish_job" && ++calls === 1;
  await due();
  await h.tick();
  h.state.loseReply = () => false;
  expect(calls).toBe(2);
  expect((await job()).last_status).toBe("changed");
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
  expect((await h.pool.query("select 1 from alerts")).rows).toHaveLength(1);
  expect(h.services.pushes).toHaveLength(1);
});

test("도중에 멈춘 일은 실패로 적고 다시 한다", async () => {
  await add({ repeat: "once", what: "say_text", title: "약", text: "약", at_time: "08:00", run_date: "2030-01-01" });
  await h.pool.query("update jobs set enabled = false, last_status = 'running', last_run_at = date_trunc('second', now()) - interval '20 minutes'");
  await h.tick();
  expect(await job()).toMatchObject({ enabled: true, last_status: "failed", last_error: "도중에 끊겼습니다." });
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
});

test("하루 AI 몫은 동시에 불러도 16번이고, 표에 직접 넣은 작업도 넘지 못한다", async () => {
  const used = await Promise.all(Array.from({ length: 30 }, () => h.pool.query("select public.use_ai_run($1, 16) as ok", [OWNER.id])));
  expect(used.filter((r) => r.rows[0].ok)).toHaveLength(16);
  await h.pool.query("insert into jobs (user_id, kind, title, detail, every_minutes, next_run_at) values ($1, 'brief', 'a', 'a', 10, now() - interval '1 minute')", [OWNER.id]);
  await due();
  await h.tick();
  expect(h.state.llmRequests).toHaveLength(0);
  expect((await job()).last_error).toContain("16번");
});

test("두 기기가 저마다 알림 내용을 받고, 켜기 전의 알림은 받지 않는다", async () => {
  const second = "https://fcm.googleapis.com/second";
  await h.pool.query("insert into alerts (user_id, title, body) values ($1, '옛날', 'x')", [OWNER.id]);
  await h.call("POST", "/push", { endpoint: DEVICE });
  await h.call("POST", "/push", { endpoint: second });
  // 새로 켠 기기는 켤 때의 시험 알림만 받는다.
  expect(await take(second)).toHaveLength(1);
  while ((await take(DEVICE)).length);
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약 드세요", at_time: "08:00" });
  await due();
  await h.tick();
  const both = await Promise.all([take(DEVICE), take(second)]);
  expect(both.map((list) => list.map((a) => a.body))).toEqual([["약 드세요"], ["약 드세요"]]);
  expect(await take("https://web.push.apple.com/unknown")).toEqual([]);
  await h.call("DELETE", "/push", { endpoint: second });
});

test("알림이 여섯 개 넘게 밀려도 순서대로 모두 오고, 띄우지 못했으면 다시 온다", async () => {
  await h.call("POST", "/push", { endpoint: DEVICE });
  while ((await take(DEVICE)).length);
  await h.pool.query("insert into alerts (user_id, title, body) select $1, 't', n::text from generate_series(11, 17) n order by n", [OWNER.id]);
  const bodies = (list: Alert[]) => list.map((a) => a.body);
  // 가져가기만 하고 띄웠다고 알리지 않았다.
  expect(bodies(await waiting(DEVICE))).toEqual(["11", "12", "13", "14", "15"]);
  expect(bodies(await take(DEVICE))).toEqual(["11", "12", "13", "14", "15"]);
  const rest = await take(DEVICE);
  expect(bodies(rest)).toEqual(["16", "17"]);
  // 늦게 온 예전 신호가 커서를 되돌리지 않는다.
  await h.json("POST", "/alerts/shown", { endpoint: DEVICE, id: rest[0]!.id - 1 });
  expect(await waiting(DEVICE)).toEqual([]);
});

test("푸시 서버가 멈췄으면 한 번 더 보내고, 못 보낸 것과 켠 기기가 없는 것을 나눠 적는다", async () => {
  await h.call("POST", "/push", { endpoint: DEVICE });
  h.services.pushes = [];
  h.services.pushStatus = 503;
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약", at_time: "08:00" });
  await due();
  await h.tick();
  expect(h.services.pushes).toHaveLength(2);
  expect((await h.json("GET", "/runs"))[0].summary).toBe("대화에 남겼지만 알림은 보내지 못했습니다.");
  await h.call("DELETE", "/push", { endpoint: DEVICE });
  await due();
  await h.tick();
  expect((await h.json("GET", "/runs"))[0].summary).toBe("대화에 남겼습니다. 알림을 켠 기기가 없습니다.");
});

test("몇 분 뒤나 날짜 없는 한 번은 매일 되풀이되지 않는다", async () => {
  expect((await add({ repeat: "once", what: "say_text", title: "a", text: "a", after_minutes: 5 })).when).toMatch(/에 한 번$/);
  const soon = await job();
  expect(soon.run_date).toMatch(/^\d{4}-\d\d-\d\d$/);
  expect((soon.next_run_at.getTime() - Date.now()) / 60_000).toBeCloseTo(5, 0);
  await h.pool.query("truncate jobs");
  expect((await add({ repeat: "once", what: "say_text", title: "a", text: "a", at_time: "08:00" })).when).toMatch(/에 한 번$/);
  expect((await job()).run_date).not.toBeNull();
  await h.pool.query("truncate jobs");
  expect((await add({ repeat: "weekly", what: "say_text", title: "a", text: "a", at_time: "08:00" })).error).toContain("요일");
  expect((await add({ what: "say_text", title: "a", text: "a", at_time: "08:00" })).error).toContain("repeat");
});

test("요일은 DB에서도 0부터 6까지만 받는다", async () => {
  const insert = (weekdays: string) => h.pool.query("insert into jobs (user_id, kind, title, detail, at_time, weekdays, next_run_at) values ($1, 'remind', 'a', 'a', '08:00', $2, now())", [OWNER.id, weekdays]);
  await insert("{0,6}");
  for (const wrong of ["{7}", "{-1,2}", "{NULL}"]) await expect(insert(wrong), wrong).rejects.toThrow("jobs_weekdays_check");
});

test("쓰지 않는 칸을 null로 채우거나 요일과 시각을 간격으로 적어도 한 번에 만든다", async () => {
  const empty = { task: null, mail_from: null, mail_words: null, repo: null, after_minutes: null, run_date: null, every_minutes: null };
  expect((await add({ ...empty, weekdays: null, repeat: "daily", what: "say_text", title: "a", text: "a", at_time: "08:00" })).when).toBe("매일 오전 8시");
  expect((await add({ ...empty, weekdays: [3], repeat: "interval", what: "say_text", title: "a", text: "a", at_time: "19:00" })).when).toBe("매주 수요일 오후 7시");
  expect((await add({ repeat: "interval", every_minutes: 1440, what: "say_text", title: "a", text: "a", at_time: "19:00" })).when).toBe("매일 오후 7시");
  // 뜻이 분명하지 않으면 어떻게 적을지 알려 준다.
  expect((await add({ repeat: "interval", every_minutes: 10080, what: "say_text", title: "a", text: "a", at_time: "19:00" })).error).toContain("weekly");
});

test("없는 번호로 띄웠다고 해도 다음 알림을 건너뛰지 않는다", async () => {
  await h.call("POST", "/push", { endpoint: DEVICE });
  while ((await take(DEVICE)).length);
  expect((await h.call("POST", "/alerts/shown", { endpoint: DEVICE, id: 999_999_999 })).status).toBe(404);
  await h.pool.query("insert into alerts (user_id, title, body) values ($1, 't', '다음')", [OWNER.id]);
  expect((await waiting(DEVICE)).map((a) => a.body)).toEqual(["다음"]);
});

test("같은 때 시작한 다른 작업의 기록이 돌아와도 거기에 적지 않는다", async () => {
  await add({ repeat: "daily", what: "say_text", title: "b", text: "b", at_time: "08:00" });
  await due();
  await h.pool.query("insert into chats (user_id, title) values ($1, '남의 것')", [OWNER.id]);
  let calls = 0;
  h.state.loseReply = ({ table }) => {
    if (table !== "finish_job" || ++calls > 1) return false;
    return true;
  };
  // 재호출이 찾을 기록보다 먼저 잡히도록 같은 시각의 다른 기록을 끼워 넣는다.
  await h.pool.query(`create or replace function public.test_twin() returns trigger language plpgsql as $$ begin
    if new.tool = 'job_remind' and not new.input ? 'twin' and pg_trigger_depth() = 1 then
      insert into public.runs (user_id, chat_id, tool, input, status, output, started_at)
        select new.user_id, id, 'job_remind', '{"twin":true}', 'succeeded', '{"summary":"그대로"}', new.started_at from public.chats where title = '남의 것';
    end if; return new; end $$`);
  await h.pool.query("create trigger test_twin before insert on runs for each row execute function public.test_twin()");
  await h.tick();
  h.state.loseReply = () => false;
  await h.pool.query("drop trigger test_twin on runs");
  await h.pool.query("drop function public.test_twin");
  const rows = (await h.pool.query("select input, output from runs where tool = 'job_remind' order by input::text desc")).rows;
  expect(calls).toBe(2);
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.input.twin).output.summary).toBe("그대로");
  expect(rows.find((r) => !r.input.twin).output.summary).not.toBe("대화에 남겼습니다.");
});

test("모델이 종류를 헷갈리면 바로잡을 말을 돌려주고, 메일 검색식은 서버가 만든다", async () => {
  expect((await add({ repeat: "daily", at_time: "08:00", what: "say_text", title: "a", text: "오늘 일정과 날씨를 정리해서 알려 주세요." })).error).toContain("research_and_report");
  expect((await add({ repeat: "interval", what: "watch_web", title: "a", task: "me/app" })).error).toContain("github_changes");
  expect((await add({ repeat: "interval", what: "watch_web", title: "a", task: "madi 저장소 변동" })).error).toContain("github_changes");
  expect((await add({ repeat: "interval", what: "new_mail", title: "a", text: "새 메일이 도착하면 알려 줘" })).saved).toBe(true);
  expect((await job()).detail).toBe("in:inbox");
  expect((await h.json("GET", "/jobs"))[0].detail).toBe("새 메일이 오면 알리기\n받은 메일 전체");
  await h.pool.query("truncate jobs");
  await add({ repeat: "interval", what: "new_mail", title: "a", mail_from: 'kim" OR in:anywhere', mail_words: "견적" });
  expect((await job()).detail).toBe('in:inbox from:"kim  OR in:anywhere" "견적"');
});

test.each([
  ["변동 없음", false], ["확인했습니다. 변동 없음.", false], ["\"변동이 없습니다.\"", false],
  ["변동 없으나 결제 오류가 났습니다.", true], ["변동 없음. 다만 배송이 하루 늦어졌습니다.", true],
])("변동 확인의 답 %s", async (answer, told) => {
  await add({ repeat: "interval", what: "watch_web", title: "가격", task: "가격 확인" });
  await h.pool.query(`update jobs set state = '{"last":"10만 원"}'`);
  h.state.llm = () => ({ content: answer });
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(told ? 1 : 0);
});

test("저장된 뒤 두 번 다 답을 잃어도 실패로 적지 않는다", async () => {
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약", at_time: "08:00" });
  await due();
  h.state.loseReply = ({ table }) => table === "finish_job";
  await h.tick();
  h.state.loseReply = () => false;
  expect(await job()).toMatchObject({ last_status: "changed", fails: 0 });
  expect(await jobMessages()).toHaveLength(1);
});

test("일정을 먼저 읽어 웹 검색이 막히면, 읽은 것을 버리고 검색부터 다시 한다", async () => {
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "일정과 날씨", at_time: "08:00" });
  await due();
  const search = [["web_search", { query: "서울 날씨" }]] as [string, object][];
  const mail = [["read_mail", { id: "mail0001" }]] as [string, object][];
  const steps = [mail, search, null, search, mail, null];
  let step = 0;
  h.state.llm = () => { const calls = steps[step++]; return calls ? { calls } : { content: `답 ${step}` }; };
  await h.tick();
  expect(step).toBe(6);
  // 다시 시작한 요청에는 앞서 읽은 메일이 없다.
  expect(JSON.stringify(h.state.llmRequests[3]!.messages)).not.toContain("30만원");
  const [message] = await jobMessages();
  expect(message.content).toBe("답 6");
  expect(message.meta.tools.map((t: { tool: string; ok: boolean }) => [t.tool, t.ok])).toEqual([["web_search", true], ["read_mail", true]]);
  h.state.llm = () => ({ content: "네." });
});

test("같은 1초에 서른 건이 넘게 바뀌어도 쪽 경계에서 빠지지 않는다", async () => {
  await add({ repeat: "interval", what: "github_changes", title: "앱", repo: "me/app" });
  const second = Math.floor(Date.now() / 1000) * 1000;
  // 먼저 바뀐 10건 뒤에 같은 1초의 35건이 이어진다.
  h.services.issues = Array.from({ length: 45 }, (_, i) => ({
    number: i + 1, title: "x", state: "open", html_url: "https://github.com/x", updated_at: new Date(second + Math.min(i - 10, 0) * 1000).toISOString().replace(/\.\d+/, ""),
  }));
  await h.pool.query("update jobs set checked_until = now() - interval '1 minute'");
  for (let i = 0; i < 4; i++) {
    await due();
    await h.tick();
  }
  const numbers = (await jobMessages()).flatMap((m) => m.content.split("\n")).map((l) => Number(l.match(/#(\d+)/)![1]));
  expect(numbers.sort((a, b) => a - b)).toEqual(Array.from({ length: 45 }, (_, i) => i + 1));
});

test("같은 1초에 읽을 수 있는 것보다 많이 바뀌면, 빠졌을 수 있다고 알린다", async () => {
  await add({ repeat: "interval", what: "github_changes", title: "앱", repo: "me/app" });
  const updated_at = new Date().toISOString().replace(/\.\d+/, "");
  h.services.issues = Array.from({ length: 160 }, (_, i) => ({ number: i + 1, title: "x", state: "open", html_url: "https://github.com/x", updated_at }));
  await h.pool.query("update jobs set checked_until = now() - interval '1 minute'");
  for (let i = 0; i < 4; i++) {
    await due();
    await h.tick();
  }
  const texts = (await jobMessages()).map((m) => m.content);
  expect(texts).toHaveLength(2);
  expect(texts[0]!.split("\n")).toHaveLength(150);
  expect(texts[1]).toContain("일부는 확인하지 못했을 수 있습니다");
});

test("메일이 천 건을 넘어도 막히지 않고, 기간을 나눠 모두 한 번씩 알린다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "새 메일" });
  const now = Math.floor(Date.now() / 1000);
  const ids = Array.from({ length: 1100 }, (_, i) => `m${String(i).padStart(5, "0")}`);
  h.services.inbox = [...ids].reverse();
  h.services.receivedAt = Object.fromEntries(ids.map((id, i) => [id, now - 1100 + i]));
  await h.pool.query("update jobs set checked_until = now() - interval '30 minutes'");
  for (let i = 0; i < 55; i++) {
    await due();
    await h.tick();
  }
  const lines = (await jobMessages()).flatMap((m) => m.content.split("\n")).map((l) => l.split("제목 ")[1]);
  expect(lines).toHaveLength(1100);
  expect(new Set(lines)).toEqual(new Set(ids));
  expect((await job()).last_status).toBe("same");
}, 30_000);

test("도는 사이에 끈 작업은 실패해도 다시 켜지지 않는다", async () => {
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "정리", at_time: "08:00" });
  await due();
  h.state.llm = async () => {
    await h.pool.query("update jobs set enabled = false");
    return new Response("no", { status: 401 });
  };
  await h.tick();
  h.state.llm = () => ({ content: "네." });
  expect(await job()).toMatchObject({ enabled: false, last_status: "failed" });
  await due();
  await h.tick();
  expect((await job()).fails).toBe(1);
});

test("할 일이 밀려 있어도 멈춘 일을 정리하고, 이어서 할 일이 다른 일을 막지 않는다", async () => {
  await add({ repeat: "interval", what: "new_mail", title: "많은 메일" });
  h.services.inbox = Array.from({ length: 80 }, (_, i) => `m${String(i).padStart(4, "0")}`);
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약", at_time: "08:00" });
  await h.pool.query("insert into jobs (user_id, kind, title, detail, at_time, next_run_at, last_status, last_run_at) values ($1, 'remind', '멈춤', 'x', '08:00', now() + interval '1 day', 'running', date_trunc('second', now()) - interval '1 hour')", [OWNER.id]);
  await h.pool.query("update jobs set next_run_at = date_trunc('second', now()) - interval '3 seconds' where kind = 'mail'");
  await h.tick();
  expect((await h.pool.query("select last_status from jobs where title = '멈춤'")).rows[0].last_status).toBe("failed");
  await h.pool.query("update jobs set next_run_at = date_trunc('second', now()) - interval '1 second' where title = '약'");
  await h.tick();
  expect((await h.pool.query("select last_status from jobs where title = '약'")).rows[0].last_status).toBe("changed");
});

test("이미 켠 기기를 다시 켜도 못 띄운 알림이 남는다", async () => {
  await h.call("POST", "/push", { endpoint: DEVICE });
  while ((await take(DEVICE)).length);
  await h.pool.query("insert into alerts (user_id, title, body) select $1, 't', n::text from generate_series(1, 3) n order by n", [OWNER.id]);
  await h.call("POST", "/push", { endpoint: DEVICE });
  expect((await waiting(DEVICE)).map((a) => a.body)).toEqual(["1", "2", "3", "앞으로 이렇게 알려 드립니다."]);
});

test("실패한 자동 작업은 실행 기록에서 다시 하고, 일부러 끈 것은 다시 켜지 않는다", async () => {
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "정리", at_time: "08:00" });
  const fails = async () => { await due(); await h.tick(); };
  h.state.llm = () => new Response("no", { status: 401 });
  await fails();
  await fails();
  const runs = () => h.json("GET", "/runs") as Promise<Run[]>;
  const list = (await runs()).filter((r) => r.status === "failed" && r.label === "예약 정리");
  expect(list.map((r) => r.retry)).toEqual(["job", null]);

  await h.json("PUT", `/jobs/${(await job()).id}`, { action: "off" });
  expect((await h.call("POST", `/runs/${list[0]!.id}/retry`)).status).toBe(409);
  await h.json("PUT", `/jobs/${(await job()).id}`, { action: "on" });

  h.state.llm = () => ({ content: "정리했습니다." });
  expect(await h.json("POST", `/runs/${list[0]!.id}/retry`)).toEqual({ chat: null });
  expect((await h.call("POST", `/runs/${list[0]!.id}/retry`)).status).toBe(409);
  await h.pool.query("update jobs set next_run_at = next_run_at - interval '1 second'");
  await h.tick();
  expect((await job()).last_status).toBe("changed");
  expect((await runs()).every((r) => r.retry === null)).toBe(true);
});

test("혼자 도는 정리에서 할 일을 읽되 고치지는 못한다", async () => {
  await h.json("POST", "/todos", { title: "서류 내기", due_on: "2026-12-30" });
  await add({ repeat: "daily", what: "research_and_report", title: "아침", task: "할 일 정리", at_time: "08:00" });
  let step = 0;
  h.state.llm = () => (step++ ? { content: "서류 내기" } : { calls: [["list_todos", {}], ["add_todo", { items: [{ title: "x" }] }]] });
  await due();
  await h.tick();
  const answers = h.state.llmRequests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => m.content);
  expect(answers[0]).toContain("서류 내기");
  expect(answers[1]).toContain("없는 도구");
  expect(await h.json("GET", "/todos")).toHaveLength(1);
  await h.pool.query("truncate todos");
});

test("크론이 겹쳐 돌아도 작업 하나는 한 번만 한다", async () => {
  await add({ repeat: "daily", what: "say_text", title: "약", text: "약 드세요", at_time: "08:00" });
  await due();
  h.services.pushes = [];
  // 저마다 다른 DB 연결로 실제 Postgres의 같은 줄을 동시에 집는다.
  await Promise.all(Array.from({ length: 8 }, () => h.tick()));
  expect(await jobMessages()).toHaveLength(1);
  expect((await h.pool.query("select 1 from alerts")).rowCount).toBe(1);
  expect(h.services.pushes).toHaveLength(1);
});

test("같은 기기에서 다른 계정이 알림을 켜면 앞 계정의 알림은 그 기기로 가지 않는다", async () => {
  const other = "22222222-2222-4222-8222-222222222222";
  await h.pool.query("alter table auth.users disable trigger only_one_owner");
  await h.pool.query("insert into auth.users values ($1, 'b')", [other]);
  await h.pool.query("alter table auth.users enable trigger only_one_owner");
  try {
    await h.pool.query("insert into alerts (user_id, title, body) values ($1, 'a', '앞 계정의 것')", [OWNER.id]);
    await new Push(h.env, Db.asServer(h.env), other).subscribe(DEVICE, "https://madi.test");
    expect(await waiting(DEVICE)).toEqual([]);
    const { rows } = await h.pool.query("select user_id from push_subscriptions where endpoint = $1", [DEVICE]);
    expect(rows).toEqual([{ user_id: other }]);
    h.services.pushes = [];
    await new Push(h.env, Db.asServer(h.env), OWNER.id).signal();
    expect(h.services.pushes).toEqual([]);
  } finally {
    await h.pool.query("delete from auth.users where id = $1", [other]);
    await h.call("POST", "/push", { endpoint: DEVICE });
  }
});
