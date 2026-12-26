import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Approval, Message, Run } from "../src/shared/types";
import { compose } from "../src/server/tools/mail-write";
import { LLM_KEY, OWNER, startHarness } from "./support/harness";

let h: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => {
  h = await startHarness();
  await h.call("POST", "/login", { email: OWNER.email, password: OWNER.password });
  await h.call("PUT", "/providers/groq/key", { key: LLM_KEY });
  await connect();
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  await h.pool.query("truncate chats, messages, approvals, runs cascade");
  Object.assign(h.services, { write: "ok", drafts: [], sent: [], events: {}, posts: [] });
});

async function connect() {
  const url = new URL((await h.json("POST", "/connections/google/start")).url);
  Object.assign(h.services, { challenge: url.searchParams.get("code_challenge")!, codeUsed: false });
  await h.call("GET", `/oauth/google/callback?${new URLSearchParams({ code: "good-code", state: url.searchParams.get("state")! })}`);
  await h.call("PUT", "/connections/github", { token: "github_pat_good" });
}

/** AI가 이 도구를 부르게 하고, 생긴 카드나 도구가 받은 오류를 돌려준다. */
async function ask(tool: string, args: object): Promise<{ approval?: Approval; result: { error?: string; status?: string; saved?: boolean } }> {
  let step = 0;
  h.state.llm = () => (step++ ? { content: "카드에서 확인해 주세요." } : { calls: [[tool, args]] });
  const events = await h.say("부탁");
  const result = JSON.parse(h.state.llmRequests.at(-1)!.messages.findLast((m) => m.role === "tool")!.content);
  return { approval: events.find((e) => e.t === "approval")?.approval, result };
}

const approve = (approval?: Approval) => h.json("POST", `/approvals/${approval!.id}/approve`);
const field = (approval: Approval | undefined, label: string) => approval!.preview.fields.find((f) => f.label === label)?.value;
const raw = (mail: { raw: string }) => Buffer.from(mail.raw, "base64url").toString();
const bodyOf = (source: string) => Buffer.from(source.split("\r\n\r\n")[1]!, "base64").toString();

const LETTER = { to: ["kim@example.com"], subject: "1월 회의 일정을 다시 정하면 좋겠습니다, 가능하신 시간을 알려 주세요", body: "안녕하세요.\n\n5일은 어떠세요?" };

test("메일은 카드에 전체를 보여 주고, 승인하면 카드 그대로 한 번만 나간다", async () => {
  const { approval, result } = await ask("send_mail", { ...LETTER, cc: ["lee@example.com"] });
  expect(result.status).toBe("waiting_for_approval");
  expect(h.services.sent).toHaveLength(0);
  expect(approval!.preview.fields).toEqual([
    { label: "보내는 사람", value: "me@gmail.com" }, { label: "받는 사람", value: "kim@example.com" }, { label: "참조", value: "lee@example.com" },
    { label: "제목", value: LETTER.subject }, { label: "내용", value: LETTER.body },
  ]);

  const [first, second] = await Promise.all([1, 2].map(() => h.call("POST", `/approvals/${approval!.id}/approve`)));
  expect([first!.status, second!.status].sort()).toEqual([200, 409]);
  expect(h.services.sent).toHaveLength(1);
  const source = raw(h.services.sent[0]!);
  expect(source).toContain("To: kim@example.com\r\nCc: lee@example.com\r\n");
  expect(source).toContain(`X-Madi-Id: ${approval!.id}`);
  expect(bodyOf(source)).toBe(LETTER.body.replace(/\n/g, "\r\n"));
  const subject = source.match(/^Subject: ((?:.*)(?:\r\n .*)*)/m)![1]!;
  expect(subject.split("\r\n ").every((p) => p.length <= 75)).toBe(true);
  expect(subject.split("\r\n ").map((p) => Buffer.from(p.slice(10, -2), "base64").toString()).join("")).toBe(LETTER.subject);
  // 실행 기록에는 받는 사람도 본문도 없다.
  expect(JSON.stringify((await h.pool.query("select * from runs")).rows)).not.toMatch(/kim@|5일/);
});

test("답장은 원래 메일의 제목과 대화를 잇는다", async () => {
  const { approval } = await ask("send_mail", { to: ["kim@example.com"], subject: "엉뚱한 제목", body: "네, 좋습니다.", reply_to_id: "mail0001" });
  expect(field(approval, "제목")).toBe("Re: 12월 견적");
  await approve(approval);
  expect(h.services.sent[0]!.threadId).toBe("thread1");
  expect(raw(h.services.sent[0]!)).toContain("In-Reply-To: <orig@example.com>\r\nReferences: <a@x>\r\n <b@x>\r\n <orig@example.com>\r\n");
  // 받은 메일의 머리글에 숨은 줄바꿈이 새 머리글이 되지 않는다.
  expect(raw(h.services.sent[0]!)).not.toContain("spy@");
  // Message-ID에 번호가 여럿 있으면 첫 번째만 쓴다.
  expect(raw(h.services.sent[0]!)).not.toContain("second@");
});

test("줄바꿈으로 머리글을 끼워 넣거나 주소가 아닌 값은 카드도 만들지 않는다", async () => {
  expect((await ask("send_mail", { ...LETTER, subject: "안녕\r\nBcc: spy@example.com" })).approval).toBeUndefined();
  expect((await ask("send_mail", { ...LETTER, to: ["kim@example.com\r\nBcc: spy@example.com"] })).approval).toBeUndefined();
  expect((await ask("send_mail", { ...LETTER, to: [] })).approval).toBeUndefined();
  expect(compose({ to: ["a@b.c"], cc: [], subject: "hi", body: "x" })).not.toContain("X-Madi-Id");
});

test("보낸 뒤 답이 끊기면 번호로 찾아 확인하고, 못 찾으면 모른다고 하며 다시 보내지 않는다", async () => {
  h.services.write = "lost";
  const lost = await approve((await ask("send_mail", LETTER)).approval);
  expect(lost.approval.status).toBe("done");
  expect(h.services.sent).toHaveLength(1);

  // 받는 사람과 제목이 같은 메일이 보낸 편지함에 있어도 번호가 다르면 보낸 것으로 보지 않는다.
  h.services.write = "down";
  const down = await approve((await ask("send_mail", LETTER)).approval);
  expect(down.approval.status).toBe("unknown");
  expect(down.message.content).toContain("확인해 주세요");
  expect(h.services.sent).toHaveLength(1);
  expect((await h.pool.query("select status from runs order by started_at")).rows.map((r) => r.status)).toEqual(["succeeded", "unknown"]);
  expect((await h.call("POST", `/approvals/${down.approval.id}/approve`)).status).toBe(409);
});

test("보내다 서버가 멈췄으면 나중에 번호로 찾아 마감한다", async () => {
  const { approval } = await ask("send_mail", LETTER);
  const stop = async (id: string) => {
    await h.pool.query("update approvals set status = 'approved', decided_at = now() - interval '5 minutes' where id = $1", [id]);
    await h.pool.query("insert into runs (user_id, approval_id, tool) values ($1, $2, 'send_mail')", [OWNER.id, id]);
    return (await h.json("GET", `/chats/${(await h.pool.query("select chat_id from approvals where id = $1", [id])).rows[0].chat_id}`)).approvals[0].status;
  };
  h.services.sent.push({ raw: Buffer.from(`X-Madi-Id: ${approval!.id}\r\n\r\n`).toString("base64url") });
  expect(await stop(approval!.id)).toBe("done");
  expect(await stop((await ask("send_mail", LETTER)).approval!.id)).toBe("unknown");
  expect(h.services.sent).toHaveLength(1);
});

test("나에게 보내 달라고 하면 연결한 주소로 바꿔 보여 주고, 계정이 바뀌면 보내지 않는다", async () => {
  const { approval } = await ask("send_mail", { ...LETTER, to: ["me"] });
  expect(field(approval, "받는 사람")).toBe("me@gmail.com");
  expect((await approve(approval)).message.content).toBe("me@gmail.com에게 메일을 보냈습니다.");
  expect(raw(h.services.sent[0]!)).toContain("To: me@gmail.com\r\n");
  expect(JSON.stringify(h.state.llmRequests.at(-1))).not.toContain("me@gmail.com");

  const cards = [(await ask("send_mail", LETTER)).approval, (await ask("add_event", { title: "x", start: "2027-01-01", end: "2027-01-01" })).approval];
  await h.pool.query("update connections set account = 'other@gmail.com' where provider = 'google'");
  for (const card of cards) expect((await approve(card)).approval).toMatchObject({ status: "failed", error: expect.stringContaining("계정이 바뀌어") });
  await h.pool.query("update connections set account = 'me@gmail.com' where provider = 'google'");
  expect(h.services.sent).toHaveLength(1);
});

test("일정 수정과 GitHub 글도 카드를 만든 계정으로만 나간다", async () => {
  const original = { id: "event1", etag: '"1"', summary: "회의", start: { date: "2027-01-05" }, end: { date: "2027-01-06" } };
  h.services.events.event1 = original;
  const cards = [
    (await ask("edit_event", { id: "event1", title: "바뀜" })).approval,
    (await ask("github_create_issue", { repo: "me/app", title: "x", body: "x" })).approval,
    (await ask("github_comment", { repo: "me/app", number: 1, body: "x" })).approval,
  ];
  expect(field(cards[1], "올리는 계정")).toBe("me-gh");
  await h.pool.query("update connections set account = 'other'");
  for (const card of cards) expect((await approve(card)).approval).toMatchObject({ status: "failed", error: expect.stringContaining("계정이 바뀌어") });
  await h.pool.query("update connections set account = case provider when 'google' then 'me@gmail.com' else 'me-gh' end");
  expect(h.services.events.event1).toEqual(original);
  expect(h.services.posts).toHaveLength(0);
});

test("초안은 바로 저장하고 보내지 않는다", async () => {
  const { approval, result } = await ask("save_draft", { subject: "초안", body: "나중에" });
  expect(approval).toBeUndefined();
  expect(result.saved).toBe(true);
  expect(h.services.drafts).toHaveLength(1);
  expect(h.services.sent).toHaveLength(0);
  expect(JSON.stringify((await h.pool.query("select * from runs")).rows)).not.toContain("나중에");
});

test("일정을 추가하고, 답이 끊겨도 두 개가 되지 않는다", async () => {
  h.services.write = "lost";
  const { approval } = await ask("add_event", { title: "치과", start: "2027-01-09T15:00", end: "2027-01-09T16:00", location: "강남" });
  expect(field(approval, "언제")).toBe("2027년 1월 9일 토요일 오후 3:00부터 오후 4:00까지");
  expect((await approve(approval)).approval.status).toBe("done");
  expect(Object.values(h.services.events)).toEqual([expect.objectContaining({
    id: approval!.id.replaceAll("-", ""), summary: "치과", start: { date: null, dateTime: "2027-01-09T15:00:00", timeZone: "Asia/Seoul" },
  })]);

  h.services.write = "ok";
  const trip = (await ask("add_event", { title: "여행", start: "2027-01-31", end: "2027-02-01" })).approval;
  expect(field(trip, "언제")).toBe("2027년 1월 31일 일요일부터 2027년 2월 1일 월요일까지 종일");
  await approve(trip);
  expect(h.services.events[trip!.id.replaceAll("-", "")]).toMatchObject({ start: { date: "2027-01-31" }, end: { date: "2027-02-02" } });
});

test("없는 날짜나 앞뒤가 바뀐 시각은 카드도 만들지 않는다", async () => {
  for (const [start, end, why] of [["2027-02-30", "2027-03-01", "없는 날짜"], ["2027-01-09T16:00", "2027-01-09T15:00", "앞서"], ["2027-01-09", "2027-01-09T15:00", "둘 다"]]) {
    const { approval, result } = await ask("add_event", { title: "x", start, end });
    expect(approval).toBeUndefined();
    expect(result.error).toContain(why);
  }
});

test("일정을 고칠 때 전과 후를 보여 주고, 그사이 바뀌었으면 고치지 않는다", async () => {
  const event = {
    id: "event1", etag: '"1"', summary: "회의", start: { dateTime: "2027-01-05T10:00:00+09:00" }, end: { dateTime: "2027-01-05T11:00:00+09:00" },
    attendees: [{ email: "kim@example.com" }, { email: "me@gmail.com", self: true }], recurringEventId: "event",
  };
  h.services.events.event1 = event;
  const args = { id: "event1", start: "2027-01-05T14:00", end: "2027-01-05T15:00" };
  const { approval } = await ask("edit_event", args);
  expect(field(approval, "언제")).toBe("전: 2027년 1월 5일 화요일 오전 10:00부터 오전 11:00까지\n후: 2027년 1월 5일 화요일 오후 2:00부터 오후 3:00까지");
  expect(field(approval, "제목")).toBeUndefined();
  expect(field(approval, "참석자")).toContain("1명");
  expect(field(approval, "반복")).toContain("이 한 번만");
  h.services.write = "lost";
  expect((await approve(approval)).approval.status).toBe("done");
  expect(h.services.events.event1).toMatchObject({ summary: "회의", start: { dateTime: "2027-01-05T14:00:00" } });

  h.services.write = "ok";
  h.services.events.event1 = event;
  const stale = (await ask("edit_event", args)).approval;
  h.services.events.event1 = { ...event, etag: '"2"', summary: "바뀐 회의" };
  const refused = await approve(stale);
  expect(refused.approval).toMatchObject({ status: "failed", error: expect.stringContaining("바뀌어") });
  expect(h.services.events.event1).toMatchObject({ summary: "바뀐 회의", start: event.start });
  expect((await ask("edit_event", { id: "event1", title: "바뀐 회의" })).result.error).toContain("바뀌는 것이 없습니다");
});

test("GitHub 글은 승인한 뒤에만 올라가고, 답이 끊기면 표시로 찾는다", async () => {
  const { approval } = await ask("github_create_issue", { repo: "me/app", title: "버튼이 안 눌림", body: "사파리에서" });
  expect(field(approval, "저장소")).toBe("me/app (비공개)");
  expect(h.services.posts).toHaveLength(0);
  h.services.write = "lost";
  const done = await approve(approval);
  expect(done.approval.status).toBe("done");
  expect(done.message.meta.tools[0].sources[0].url).toBe("https://github.com/me/app/issues/7");
  expect(h.services.posts).toEqual([{ path: "/repos/me/app/issues", title: "버튼이 안 눌림", body: `사파리에서\n\n<!-- madi:${approval!.id} -->` }]);

  h.services.posts = [];
  const comment = (await ask("github_comment", { repo: "me/app", number: 1, body: "고쳤습니다" })).approval;
  expect(field(comment, "어디에")).toBe("me/app #1\n버그");
  expect((await approve(comment)).approval.status).toBe("done");
  h.services.write = "down";
  expect((await approve((await ask("github_comment", { repo: "me/app", number: 1, body: "고쳤습니다" })).approval)).approval.status).toBe("unknown");
  expect(h.services.posts).toHaveLength(1);
});

test("쓰기 권한 없이 연결했으면 카드 대신 다시 연결하라고 알린다", async () => {
  await h.pool.query("update connections set scopes = $1 where provider = 'google'", [["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/calendar.readonly"]]);
  expect((await h.json("GET", "/connections"))[0].missing).toEqual(["메일 쓰기", "일정 쓰기"]);
  for (const [tool, args] of [["send_mail", LETTER], ["save_draft", LETTER], ["add_event", { title: "x", start: "2027-01-01", end: "2027-01-01" }]] as const) {
    const { approval, result } = await ask(tool, args);
    expect(approval).toBeUndefined();
    expect(result.error).toContain("다시 연결");
  }
});

test("보내지 못한 일은 새 카드로 한 번만 다시 하고, 모르는 일과 끝난 일은 다시 하지 않는다", async () => {
  const runs = () => h.json("GET", "/runs") as Promise<Run[]>;
  await connect();
  const { approval } = await ask("send_mail", LETTER);
  // 연결이 풀려 보내기 전에 멈춘다.
  await h.call("DELETE", "/connections/google");
  expect((await approve(approval)).approval.status).toBe("failed");
  const [failed] = await runs();
  expect(failed).toMatchObject({ status: "failed", approved: true, retry: "card", chat_id: approval!.chat_id });

  // 카드를 만들지 못하면 나중에 다시 누를 수 있게 남겨 둔다.
  expect((await h.call("POST", `/runs/${failed!.id}/retry`)).status).toBe(400);
  await connect();
  const answers = await Promise.all([h.call("POST", `/runs/${failed!.id}/retry`), h.call("POST", `/runs/${failed!.id}/retry`)]);
  expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
  expect(h.services.sent).toHaveLength(0);
  const { approvals, messages } = await h.json("GET", `/chats/${approval!.chat_id}`) as { approvals: Approval[]; messages: Message[] };
  const card = approvals.find((a) => a.status === "pending")!;
  expect(messages.at(-1)!.meta.approvals).toEqual([card.id]);
  expect(card.preview).toEqual(approval!.preview);
  expect((await approve(card)).approval.status).toBe("done");
  expect(h.services.sent).toHaveLength(1);
  expect((await runs()).every((r) => r.retry === null)).toBe(true);
  expect((await h.call("POST", `/runs/${(await runs())[0]!.id}/retry`)).status).toBe(409);

  await h.pool.query("update runs set status = 'unknown', input = '{}'");
  for (const r of await runs()) {
    expect(r.retry).toBeNull();
    expect((await h.call("POST", `/runs/${r.id}/retry`)).status).toBe(409);
  }
  expect(h.services.sent).toHaveLength(1);
});
