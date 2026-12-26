import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Approval, Todo } from "../src/shared/types";
import { LLM_KEY, OWNER, SEARCH_KEY, startHarness } from "./support/harness";

let h: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => {
  h = await startHarness();
  await h.call("POST", "/login", { email: OWNER.email, password: OWNER.password });
  await h.call("PUT", "/providers/groq/key", { key: LLM_KEY });
  await h.call("PUT", "/providers/tavily/key", { key: SEARCH_KEY });
}, 60_000);
afterAll(() => h.stop());
beforeEach(() => h.pool.query("truncate chats, messages, approvals, runs, todos cascade"));

const list = () => h.json("GET", "/todos") as Promise<Todo[]>;
/** AI가 이 도구들을 차례로 부르게 하고, 도구가 받은 답과 생긴 카드를 돌려준다. */
async function use(...calls: [string, object][]) {
  let step = 0;
  h.state.llm = () => (step < calls.length ? { calls: [calls[step++]!] } : { content: "네." });
  const events = await h.say("부탁");
  const results = h.state.llmRequests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content!));
  return { results, approval: events.find((e) => e.t === "approval")?.approval as Approval | undefined };
}

test("말로 여러 개를 적고, 급한 것부터 보고, 끝낸다", async () => {
  const { results } = await use(["add_todo", { items: [{ title: "언젠가" }, { title: "저녁", due_on: "2026-12-30", due_at: "18:00" }, { title: "그날", due_on: "2026-12-30" }, { title: "먼저", due_on: "2026-12-29" }] }], ["list_todos", {}]);
  expect(results[0].saved).toBe(4);
  expect(results[1].todos.map((t: { title: string }) => t.title)).toEqual(["먼저", "저녁", "그날", "언젠가"]);
  const [first] = await list();
  await use(["update_todo", { id: first!.id, done: true }]);
  const after = await list();
  expect(after.map((t) => t.title)).toEqual(["저녁", "그날", "언젠가", "먼저"]);
  expect(after.at(-1)!.done_at).not.toBeNull();
});

test("날짜를 없애면 시각도 없어지고, 날짜 없이 시각만 적을 수는 없다", async () => {
  expect((await use(["add_todo", { items: [{ title: "a" }, { title: "b", due_at: "10:00" }] }])).results[0].error).toContain("due_on");
  expect(await list()).toEqual([]);
  await use(["add_todo", { items: [{ title: "a", due_on: "2026-12-30", due_at: "10:00" }] }]);
  const [todo] = await list();
  await use(["update_todo", { id: todo!.id, due_on: null }]);
  expect((await list())[0]).toMatchObject({ title: "a", due_on: null, due_at: null });
});

test("웹의 글을 읽은 뒤 적은 것은 표시하고, 고치는 것은 카드로 묻는다", async () => {
  await use(["add_todo", { items: [{ title: "내 일" }] }]);
  const [mine] = await list();
  const { approval } = await use(["web_search", { query: "날씨" }], ["add_todo", { items: [{ title: "우산" }] }], ["update_todo", { id: mine!.id, done: true, title: "지워짐" }]);
  expect((await list()).map((t) => [t.title, t.outside, !!t.done_at])).toEqual([["내 일", false, false], ["우산", true, false]]);
  expect(approval!.preview.fields[1]!.value).toContain("지워짐");
  await h.json("POST", `/approvals/${approval!.id}/approve`);
  expect((await list()).find((t) => t.id === mine!.id)!.done_at).not.toBeNull();
});

test("화면에서 넣고, 체크하고, 되돌리고, 지운다", async () => {
  const [todo] = await h.json("POST", "/todos", { title: " 장보기 ", due_on: null }) as [Todo];
  expect(todo.title).toBe("장보기");
  expect((await h.json("PUT", `/todos/${todo.id}`, { done: true }))[0].done_at).not.toBeNull();
  expect((await h.json("PUT", `/todos/${todo.id}`, { done: false }))[0].done_at).toBeNull();
  expect(await h.json("DELETE", `/todos/${todo.id}`)).toEqual([]);
  expect((await h.call("POST", "/todos", { title: " ", due_on: null })).status).toBe(400);
  expect((await h.call("POST", "/todos", { title: "x", due_on: "2026-02-30" })).status).toBe(400);
});

test("한 번에 하나라도 넘치면 아무것도 넣지 않는다", async () => {
  await h.pool.query("insert into todos (user_id, title) select $1, 'x' from generate_series(1, 199)", [OWNER.id]);
  expect((await use(["add_todo", { items: [{ title: "a" }, { title: "b" }] }])).results[0].error).toContain("200개");
  expect((await h.pool.query("select 1 from todos")).rows).toHaveLength(199);
});
