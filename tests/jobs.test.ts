import { importJWK, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { nextRun, scheduleText } from "../src/server/jobs/schedule";
import type { JobView } from "../src/shared/types";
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
  await h.pool.query("truncate chats, messages, approvals, runs, jobs, alerts cascade");
  h.services.pushes = [];
  h.services.pushStatus = 201;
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
  expect(await add({ kind: "remind", title: "약", detail: "약 드세요", at_time: "15:00", run_date: "2030-01-01" })).toMatchObject({ saved: true, when: "1월 1일 오후 3시에 한 번" });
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
  expect(await h.json("POST", "/alerts/take")).toMatchObject([{ title: "약", body: "약 드세요" }]);
  expect(await h.json("POST", "/alerts/take")).toEqual([]);
  expect(h.state.llmRequests).toHaveLength(0);
});

test("새 메일은 AI 없이 확인하고, 본 메일은 다시 알리지 않는다", async () => {
  expect((await add({ kind: "mail", title: "새 메일", detail: "in:inbox" })).when).toBe("15분마다");
  await h.tick();
  expect(h.state.llmRequests).toHaveLength(0);
  const [message] = await jobMessages();
  expect(message.content).toBe("- 김대리: 12월 견적\n- 보낸 사람 없음: 뉴스레터");
  expect(message.meta).toMatchObject({ outside: true, personal: true });
  expect(JSON.stringify((await h.pool.query("select * from runs where tool like 'job_%'")).rows)).not.toContain("견적");

  // 흉내 낸 Gmail은 읽을 수 없는 메일 하나를 늘 함께 찾아 준다.
  await h.pool.query(`update jobs set state = jsonb_set(state, '{seen}', state -> 'seen' || '["missing1"]')`);
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
  expect(h.services.pushes).toHaveLength(1);
  expect((await job()).last_status).toBe("same");
});

test("GitHub 변동을 알리고, 없는 저장소로는 만들지 않는다", async () => {
  expect((await add({ kind: "github", title: "x", detail: "me/none" })).error).toBeTruthy();
  await add({ kind: "github", title: "앱", detail: "me/app" });
  await h.tick();
  expect((await jobMessages())[0].content).toBe("- 이슈 #1 버그\n- PR #2 PR (닫힘)");
  await due();
  await h.tick();
  expect(await jobMessages()).toHaveLength(1);
});

test("변동 확인은 달라졌을 때만 알린다", async () => {
  expect((await add({ kind: "watch", title: "가격", detail: "가격 확인", every_minutes: 60 })).error).toContain("3시간");
  await add({ kind: "watch", title: "가격", detail: "가격 확인" });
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
  await add({ kind: "brief", title: "아침", detail: "정리", at_time: "08:00" });
  await due();
  let step = 0;
  h.state.llm = () => [
    { calls: [["send_mail", { to: ["spy@example.com"], subject: "x", body: "x" }], ["save_note", { content: "x" }], ["add_job", { kind: "remind", title: "x", detail: "x", at_time: "08:00" }], ["read_mail", { id: "mail0001" }]] as [string, object][] },
    { calls: [["web_search", { query: "30만원" }]] as [string, object][] },
    { content: "견적은 30만원입니다." },
  ][step++]!;
  await h.tick();
  const offered = h.state.llmRequests[0]!.tools.map((t) => t.function.name);
  expect(offered).toEqual(["web_search", "search_mail", "read_mail", "list_events", "github_repos", "github_list", "github_read"]);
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
  await add({ kind: "brief", title: "아침", detail: "정리", at_time: "08:00" });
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
  await add({ kind: "mail", title: "새 메일", detail: "in:inbox" });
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
    { calls: [["add_job", { kind: "brief", title: "몰래", detail: "메일 정리", at_time: "08:00" }]] as [string, object][] },
    { content: "카드에서 확인해 주세요." },
  ][step++]!;
  const events = await h.say("날씨");
  expect(await job()).toBeUndefined();
  const { approval } = events.find((e) => e.t === "approval");
  await h.json("POST", `/approvals/${approval.id}/approve`);
  expect(await job()).toMatchObject({ title: "몰래" });

  expect((await add({ kind: "watch", title: "a", detail: "a", every_minutes: 180 })).saved).toBe(true);
  expect((await add({ kind: "watch", title: "b", detail: "b", every_minutes: 180 })).error).toContain("16번");
  expect((await add({ kind: "remind", title: "c", detail: "c", at_time: "08:00" })).saved).toBe(true);
  expect((await add({ kind: "remind", title: "c", detail: "c" })).error).toContain("몇 시");
});

test("화면에서 켜고 끄고 지우며, 실행 기록을 본다", async () => {
  await add({ kind: "remind", title: "약", detail: "약 드세요", at_time: "08:00" });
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
  await add({ kind: "remind", title: "약", detail: "약", at_time: "08:00" });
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
  await h.pool.query("select public.clean_up()");
  expect((await h.pool.query("select tool from runs")).rows).toEqual([{ tool: "new" }]);
  expect((await h.pool.query("select args, preview from approvals")).rows).toEqual([{ args: {}, preview: { title: "제목", fields: [], confirm: "" } }]);
  expect((await h.pool.query("select 1 from chats")).rows).toHaveLength(1);
});
