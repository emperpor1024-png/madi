import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** 줄에 선 말을 시험이 정한 때에 읽기 시작하는 브라우저 */
class Words { onstart?: () => void; onend?: () => void; onerror?: () => void; constructor(public text: string) {} }
let line: Words[] = [];
let read: string[] = [];
let starts = true;
const start = (words: Words) => { if (!line.includes(words)) return; read.push(words.text); words.onstart?.(); setTimeout(() => words.onend?.(), 500); };

beforeEach(() => {
  vi.useFakeTimers();
  [line, read, starts] = [[], [], true];
  const speechSynthesis = { getVoices: () => [], cancel: () => { line = []; }, speak: (words: Words) => { line.push(words); if (starts) setTimeout(start, 10, words); else setTimeout(start, 5_000, words); } };
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("SpeechSynthesisUtterance", Words);
  vi.stubGlobal("localStorage", { getItem: () => null, removeItem() {} });
  vi.stubGlobal("location", { href: "https://madi.test/" });
  vi.stubGlobal("addEventListener", () => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const load = () => import("../src/web/voice");

test("3초 안에 시작하지 못한 말은 줄에서 빼서, 뒤늦게 소리가 나지 않는다", async () => {
  const { speak } = await load();
  starts = false;
  const first = speak("늦은 말입니다.");
  await vi.advanceTimersByTimeAsync(3_000);
  await first;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toEqual([]);
  starts = true;
  const second = speak("다음 말입니다.");
  await vi.advanceTimersByTimeAsync(10_000);
  await second;
  expect(read).toEqual(["다음 말입니다."]);
});

test("읽는 도중에 멈추면 남은 문장을 읽지 않는다", async () => {
  const { speak, hush } = await load();
  const whole = speak("하나입니다. 둘입니다. 셋입니다.");
  await vi.advanceTimersByTimeAsync(100);
  hush();
  await vi.advanceTimersByTimeAsync(5_000);
  await whole;
  expect(read).toEqual(["하나입니다."]);
});

test("한마디도 소리 나지 않았으면 알린다", async () => {
  const { speak } = await load();
  const spoken = speak("안녕하세요.");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await spoken).toBe(true);
  // 누르지 않은 iPhone은 아무 신호 없이 말을 버린다.
  (window as unknown as { speechSynthesis: { speak(): void } }).speechSynthesis.speak = () => undefined;
  const again = vi.fn();
  const dropped = speak("안녕하세요.", { again });
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await dropped).toBe(false);
  expect(again).toHaveBeenCalledTimes(1);
});

test("눌러서 소리를 풀었는데 첫마디가 버려지면 한 번 더 말한다", async () => {
  const { speak } = await load();
  const first = speak("하나입니다.");
  await vi.advanceTimersByTimeAsync(1_000);
  await first;
  const { speechSynthesis } = window;
  const real = speechSynthesis.speak.bind(speechSynthesis);
  let drop = true;
  speechSynthesis.speak = (words) => { if (!drop) real(words); drop = false; };
  const second = speak("둘입니다.");
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await second).toBe(true);
  expect(read).toEqual(["하나입니다.", "둘입니다."]);
  // 다시 해 보기 전에 그만두면 말하지 않는다.
  drop = true;
  const { hush } = await load();
  const third = speak("셋입니다.");
  await vi.advanceTimersByTimeAsync(1_000);
  hush();
  await vi.advanceTimersByTimeAsync(5_000);
  await third;
  expect(read).toEqual(["하나입니다.", "둘입니다."]);
});

test("부르면 만들어 둔 소리로 대답하고, 그 소리가 막히면 기기 목소리로 말한다", async () => {
  const played: string[] = [];
  let how: "plays" | "blocked" | "error" | "stuck" = "plays";
  vi.stubGlobal("Audio", class {
    src = ""; onended?: () => void; onerror?: () => void;
    pause() {}
    play() {
      if (how === "blocked") return Promise.reject(new Error("NotAllowedError"));
      if (how === "error") setTimeout(() => this.onerror?.(), 50);
      if (how !== "plays") return Promise.resolve();
      played.push(this.src); setTimeout(() => this.onended?.(), 800);
      return Promise.resolve();
    }
  });
  vi.resetModules();
  const { speak, GREETING, INTERRUPTED } = await load();
  const spoken = speak(GREETING);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await spoken).toBe(true);
  const cut = speak(INTERRUPTED);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await cut).toBe(true);
  expect(played.map((file) => file.split("/").at(-1))).toEqual(["greeting.m4a", "interrupted.m4a"]);
  expect(read).toEqual([]);
  how = "blocked";
  const fallback = speak(GREETING);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await fallback).toBe(true);
  expect(read).toEqual([GREETING]);
  // 파일이 없거나 깨졌을 때, 틀었는데 끝나지 않을 때
  for (const [broken, ms] of [["error", 2_000], ["stuck", 5_000]] as const) {
    how = broken;
    const other = speak(INTERRUPTED);
    await vi.advanceTimersByTimeAsync(ms);
    expect(await other, broken).toBe(true);
    expect(read.at(-1), broken).toBe(INTERRUPTED);
  }
});
