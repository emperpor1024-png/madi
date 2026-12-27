import { expect, test, vi } from "vitest";
import type { Chat, JobView, Todo } from "../src/shared/types";

vi.stubGlobal("location", { href: "https://madi.test/" });
const { dueToday, runsToday } = await import("../src/web/today");
const { byAge } = await import("../src/web/pages");
/** 서울 2026년 12월 28일 오전 1시. UTC로는 아직 27일이다. */
const now = Date.parse("2026-12-27T16:00:00Z");

test("첫 화면에는 서울 날짜로 오늘까지이거나 지난 할 일만 나온다", () => {
  const todo = (id: string, due_on: string | null, done_at: string | null = null) => ({ id, due_on, done_at }) as Todo;
  const list = [todo("지남", "2026-12-26"), todo("오늘", "2026-12-28"), todo("내일", "2026-12-29"), todo("언젠가", null), todo("끝냄", "2026-12-28", "2026-12-27T15:30:00Z")];
  expect(dueToday(list, now).map((t) => t.id)).toEqual(["지남", "오늘"]);
});

test("오늘 도는 자동 작업만 이른 순서로 나온다", () => {
  const job = (id: string, next_run_at: string, more = {}) => ({ id, next_run_at, at_time: "08:00", enabled: true, ...more }) as JobView;
  const list = [job("저녁", "2026-12-28T10:00:00Z"), job("아침", "2026-12-27T23:00:00Z"), job("모레", "2026-12-28T23:00:00Z"), job("꺼짐", "2026-12-27T23:00:00Z", { enabled: false }), job("늘", "2026-12-27T16:10:00Z", { at_time: null })];
  expect(runsToday(list, now).map((j) => j.id)).toEqual(["아침", "저녁"]);
});

test("지난 대화를 며칠 전인지로 묶고 빈 묶음은 만들지 않는다", () => {
  const today = new Date(2026, 11, 28, 1);
  const chat = (id: string, daysAgo: number) => ({ id, updated_at: new Date(2026, 11, 28 - daysAgo, 0, 30).toISOString() }) as Chat;
  expect(byAge([chat("a", 0), chat("b", 1), chat("c", 1), chat("d", 30)], today).map(([age, list]) => [age, list.map((c) => c.id)]))
    .toEqual([["오늘", ["a"]], ["어제", ["b", "c"]], ["그 전", ["d"]]]);
});
