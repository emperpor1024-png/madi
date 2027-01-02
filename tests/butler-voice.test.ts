import { afterEach, beforeEach, expect, test, vi } from "vitest";

interface Made { t: string; id: number; text: string; upTo: number }
/** 시험이 정한 순서로 대답하는 일꾼 */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: { message: string }) => void;
  sent: Made[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage(message: Made) { this.sent.push(message); }
  terminate() {}
  tell(data: unknown) { this.onmessage?.({ data }); }
  makes(text: string) { return this.sent.filter((m) => m.t === "make" && m.text === text); }
}
let context: { state: string };
let created = 0;
let ends = true;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeWorker.all = [];
  created = 0;
  ends = true;
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
  vi.stubGlobal("location", { href: "https://madi.test/" });
  vi.stubGlobal("addEventListener", () => undefined);
  vi.stubGlobal("caches", { delete: async () => true });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", async () => new Response("{}"));
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("AudioContext", class {
    state = "running"; destination = {};
    constructor() { context = this; }
    resume() { return Promise.resolve(); }
    createBuffer(_: number, length: number, rate: number) { created++; return { duration: length / rate, copyToChannel() {} }; }
    createBufferSource() {
      const source = { onended: null as null | (() => void), connect() {}, stop() {}, start() { if (context.state === "running" && ends) setTimeout(() => source.onended?.(), 500); } };
      return source;
    }
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const sound = (id: number) => ({ t: "made", id, sound: new Float32Array(100), rate: 200 });
async function turnedOn() {
  const { butler } = await import("../src/web/butler");
  butler.turnOn();
  const worker = FakeWorker.all.at(-1)!;
  worker.tell({ t: "ready", ms: 500, gpu: true });
  return { butler, worker };
}

test("끈 뒤에 늦게 온 말은 새로 켠 것과 섞이지 않는다", async () => {
  const { butler, worker } = await turnedOn();
  const [making] = butler.make(["하나입니다."]);
  await butler.turnOff();
  expect(await making).toBeNull();
  worker.tell(sound(worker.makes("하나입니다.")[0]!.id));
  worker.tell({ t: "ready", ms: 1, gpu: true });
  expect([butler.now().t, created]).toEqual(["off", 0]);
  butler.turnOn();
  FakeWorker.all.at(-1)!.tell({ t: "ready", ms: 500, gpu: true });
  expect(butler.now().t).toBe("on");
  // 먼저 끈 일꾼의 오류가 늦게 와도 새 일꾼은 그대로다.
  const mine = FakeWorker.all.at(-1)!;
  const closed = vi.spyOn(mine, "terminate");
  worker.onerror!({ message: "late" });
  expect([butler.now().t, closed.mock.calls.length]).toEqual(["on", 0]);
  mine.onerror!({ message: "now" });
  expect([butler.now().t, closed.mock.calls.length]).toEqual(["off", 1]);
});

test("소리가 막혀 끝나지 않으면 읽은 것으로 치지 않는다", async () => {
  const { butler, worker } = await turnedOn();
  const [making] = butler.make(["하나입니다."]);
  worker.tell(sound(worker.makes("하나입니다.")[0]!.id));
  const played = butler.play(making, () => true);
  await vi.advanceTimersByTimeAsync(600);
  expect(await played).toBe(true);
  context.state = "interrupted";
  const blocked = butler.play(making, () => true);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await blocked).toBe(false);
});

test("소리 길이 열려 있어도 끝났다는 신호가 없으면 기기 목소리로 읽는다", async () => {
  const read: string[] = [];
  class Words { onstart?: () => void; onend?: () => void; constructor(public text: string) {} }
  const speechSynthesis = { getVoices: () => [], cancel() {}, speak: (words: Words) => { read.push(words.text); setTimeout(() => { words.onstart?.(); words.onend?.(); }, 100); } };
  vi.stubGlobal("window", { speechSynthesis });
  vi.stubGlobal("speechSynthesis", speechSynthesis);
  vi.stubGlobal("SpeechSynthesisUtterance", Words);
  const { worker } = await turnedOn();
  const { speak } = await import("../src/web/voice");
  ends = false;
  const spoken = speak("하나입니다.");
  await vi.advanceTimersByTimeAsync(0);
  worker.tell(sound(worker.makes("하나입니다.")[0]!.id));
  await vi.advanceTimersByTimeAsync(2_400);
  expect(read).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(context.state).toBe("running");
  expect(await spoken).toBe(true);
  expect(read).toEqual(["하나입니다."]);
});

const IPHONE = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)" };

test("iPhone은 원래 판의 표시와 파일을 지우고, 줄인 판만 마디 서버에서 받는다", async () => {
  const dropped: string[] = [];
  vi.stubGlobal("caches", { delete: async (name: string) => !!dropped.push(name) });
  vi.stubGlobal("navigator", IPHONE);
  localStorage.setItem("madi-butler", "on");
  localStorage.setItem("madi-butler-starting", "1");
  const { butler } = await import("../src/web/butler");
  expect([localStorage.getItem("madi-butler"), localStorage.getItem("madi-butler-starting"), dropped[0]]).toEqual([null, null, "madi-butler-v2"]);
  // 스스로 켜기 전에는 받지 않는다.
  butler.wake();
  expect([FakeWorker.all.length, butler.now().t]).toEqual([0, "off"]);
  butler.turnOn();
  const load = FakeWorker.all[0]!.sent[0] as unknown as { light: boolean; cache: string; files: Record<string, { split?: true; relay?: string }> };
  expect([load.light, load.cache, load.files.vector!.split, load.files.vector!.relay]).toEqual([true, "madi-butler-light-v1", true, "https://madi.test/api/butler/light/vector"]);
});

test("소리를 만들다가 앱이 꺼졌으면 다음에는 켜지 않는다", async () => {
  vi.stubGlobal("navigator", IPHONE);
  const first = await turnedOn();
  expect(localStorage.getItem("madi-butler-light-starting")).toBeNull();
  first.butler.make(["하나입니다.", "둘입니다."]);
  first.worker.tell(sound(first.worker.makes("하나입니다.")[0]!.id));
  expect(localStorage.getItem("madi-butler-light-starting")).toBe("1");
  first.worker.tell({ t: "failed", id: first.worker.makes("둘입니다.")[0]!.id, why: "dropped" });
  expect(localStorage.getItem("madi-butler-light-starting")).toBeNull();
  first.butler.make(["셋입니다."]);
  vi.resetModules();
  const { butler } = await import("../src/web/butler");
  butler.wake();
  expect([FakeWorker.all.length, butler.now(), localStorage.getItem("madi-butler-light")]).toEqual([1, { t: "off", why: expect.stringContaining("앱이 꺼졌습니다") }, null]);
});

test("첫마디는 쉼표까지만 먼저 만들고, 첫소리가 난 때를 한 번 알린다", async () => {
  vi.stubGlobal("window", {});
  const { worker } = await turnedOn();
  const { speak } = await import("../src/web/voice");
  const started = vi.fn();
  const spoken = speak("서울은 내일 맑고, 낮에는 5도입니다. 바람은 약합니다.", { started });
  await vi.advanceTimersByTimeAsync(0);
  const made = worker.sent.filter((m) => m.t === "make") as (Made & { first: boolean })[];
  expect(made.map((m) => [m.text, m.first])).toEqual([["서울은 내일 맑고,", true], ["낮에는 5도입니다.", false], ["바람은 약합니다.", false]]);
  made.forEach((m) => worker.tell(sound(m.id)));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await spoken).toBe(true);
  expect(started).toHaveBeenCalledTimes(1);
});
