import { afterEach, beforeEach, expect, test, vi } from "vitest";

interface Made { t: string; id: number; text: string; keep: boolean; upTo: number }
/** 시험이 정한 순서로 대답하는 일꾼 */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage?: (event: { data: unknown }) => void;
  sent: Made[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage(message: Made) { this.sent.push(message); }
  terminate() {}
  tell(data: unknown) { this.onmessage?.({ data }); }
  makes(text: string) { return this.sent.filter((m) => m.t === "make" && m.text === text); }
}
let context: { state: string };
let created = 0;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeWorker.all = [];
  created = 0;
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
      const source = { onended: null as null | (() => void), connect() {}, stop() {}, start() { if (context.state === "running") setTimeout(() => source.onended?.(), 500); } };
      return source;
    }
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const HELLO = "네, 말씀하세요.";
const sound = (id: number) => ({ t: "made", id, sound: new Float32Array(100), rate: 200 });
async function turnedOn() {
  const { butler } = await import("../src/web/butler");
  butler.turnOn();
  const worker = FakeWorker.all.at(-1)!;
  worker.tell({ t: "ready", ms: 500, gpu: true });
  return { butler, worker };
}

test("부르면 할 말은 한 번만 만들고, 다른 말을 멈춰도 버리지 않는다", async () => {
  const { butler, worker } = await turnedOn();
  butler.stop();
  const [first] = butler.make([HELLO]);
  const [second] = butler.make([HELLO]);
  expect(worker.makes(HELLO)).toMatchObject([{ keep: true }]);
  worker.tell(sound(worker.makes(HELLO)[0]!.id));
  expect(await first).toBe(await second);
  expect(await first).not.toBeNull();
  butler.make(["다른 말입니다."]);
  expect(worker.makes("다른 말입니다.")).toMatchObject([{ keep: false }]);
});

test("끈 뒤에 늦게 온 말은 새로 켠 것과 섞이지 않는다", async () => {
  const { butler, worker } = await turnedOn();
  const [making] = butler.make(["하나입니다."]);
  await butler.turnOff();
  expect(await making).toBeNull();
  worker.tell(sound(worker.makes("하나입니다.")[0]!.id));
  worker.tell({ t: "ready", ms: 1, gpu: true });
  expect([butler.now().t, created]).toEqual(["off", 0]);
  butler.turnOn();
  const next = FakeWorker.all.at(-1)!;
  next.tell({ t: "ready", ms: 500, gpu: true });
  expect(next.makes(HELLO)).toHaveLength(1);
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
