import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { load, PARTS, PIECE, soundOf, store, trimmed } from "../src/shared/butler-files";

const body = new Uint8Array(PIECE * 3 + 1000).map((_, i) => i * 7);
const good = { url: "https://huggingface.co/a/b.onnx", bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
const PIECES = 4;

type Answer = (part: Uint8Array<ArrayBuffer>, from: number) => Response;
/** 조각을 청하면 그 범위를 주는 서버와, 본문을 끝까지 읽은 뒤에만 저장하는 캐시 */
function net(answer: Answer = (part) => new Response(part, { status: 206 })) {
  const kept = new Map<string, ArrayBuffer>();
  const asked: number[] = [];
  const cache = {
    put: async (url: RequestInfo | URL, r: Response) => void kept.set(String(url), await r.arrayBuffer()),
    match: async (url: RequestInfo | URL) => (kept.has(String(url)) ? new Response(kept.get(String(url))!) : undefined),
    delete: async (url: RequestInfo | URL) => kept.delete(String(url)),
  };
  const it = { answer, kept, asked, got: 0, cache, run: (source = good) => store(cache, source, (n) => { it.got += n; }, {
    rest: async () => undefined,
    get: async (_, init) => {
      const [, from, to] = new Headers(init?.headers).get("range")!.match(/^bytes=(\d+)-(\d+)$/)!.map(Number);
      asked.push(from! / PIECE);
      return it.answer(body.slice(from, to! + 1), from!);
    },
  }).then(() => null, String) };
  return it;
}
/** 조각을 받다가 연결이 끊긴다. */
const cut = (part: Uint8Array<ArrayBuffer>) => {
  let sent = false;
  return new Response(new ReadableStream({ pull(out) { if (sent) out.error(new TypeError("network lost")); else out.enqueue(part.slice(0, 1000)); sent = true; } }), { status: 206 });
};

test("조각으로 나눠 받아 확인하고, 이어 붙이면 원래 파일이다", async () => {
  const it = net();
  expect(await it.run()).toBeNull();
  expect([it.asked.sort(), it.got]).toEqual([[0, 1, 2, 3], body.length]);
  expect(createHash("sha256").update(await load(it.cache, good)).digest("hex")).toBe(good.sha256);
  // 이미 있으면 다시 받지 않는다.
  expect(await it.run()).toBeNull();
  expect(it.asked).toHaveLength(PIECES);
});

test("받다가 끊기면 그 조각만 다시 받는다", async () => {
  const it = net();
  const whole = it.answer;
  let cuts = 3;
  it.answer = (part, from) => (from === PIECE && cuts-- > 0 ? cut(part) : whole(part, from));
  expect(await it.run()).toBeNull();
  expect(it.asked.filter((i) => i === 1)).toHaveLength(4);
  expect(it.asked.filter((i) => i !== 1).sort()).toEqual([0, 2, 3]);
});

test("끝내 끊기면 파일과 조각을 알리고, 다시 하면 받은 조각은 건너뛴다", async () => {
  const it = net();
  const whole = it.answer;
  it.answer = (part, from) => (from === PIECE * 3 ? cut(part) : whole(part, from));
  expect(await it.run()).toMatch(/network b\.onnx 4\/4 .*network lost/);
  expect(it.kept.has(good.url)).toBe(false);
  it.answer = whole;
  it.asked.length = it.got = 0;
  expect(await it.run()).toBeNull();
  expect([it.asked, it.got]).toEqual([[3], body.length]);
});

test("Safari처럼 조각 대신 통째로 오면 마디 서버에서 조각을 받는다", async () => {
  const it = net();
  const relayed: string[] = [];
  let direct = 0;
  const source = { ...good, relay: "https://madi.test/api/butler/vector" };
  await store(it.cache, source, () => undefined, {
    rest: async () => undefined,
    get: async (url) => {
      if (!String(url).startsWith(source.relay)) { direct++; return new Response(body); }
      const i = Number(String(url).split("/").at(-1));
      relayed.push(String(url));
      return new Response(body.slice(i * PIECE, (i + 1) * PIECE));
    },
  });
  // 통째로 온다는 것을 알고 나면 그 파일은 곧바로 마디 서버에 청한다.
  expect([direct, relayed.length]).toEqual([3, PIECES]);
  expect(createHash("sha256").update(await load(it.cache, source)).digest("hex")).toBe(good.sha256);
});

test("바쁜 서버에는 다시 묻고, 없는 파일은 바로 그만둔다", async () => {
  const it = net();
  const whole = it.answer;
  let busy = 2;
  it.answer = (part, from) => (busy-- > 0 ? new Response("", { status: 503 }) : whole(part, from));
  expect(await it.run()).toBeNull();
  const none = net(() => new Response("", { status: 404 }));
  expect(await none.run()).toContain("status b.onnx 404");
  expect(none.asked.length).toBeLessThanOrEqual(3);
});

test.each<[string, Answer, string]>([
  ["조각을 달라는데 전체를 준 200", () => new Response(body), "status"],
  ["로그인 화면", () => new Response("<html>", { status: 206, headers: { "content-type": "text/html; charset=utf-8" } }), "html"],
  ["잘린 조각", (part) => new Response(part.slice(0, -1), { status: 206 }), "size"],
  ["크기는 같고 한 글자가 다른 파일", (part, from) => new Response(from ? part : part.with(5, 0), { status: 206 }), "hash"],
])("%s는 다 받은 것으로 치지 않는다", async (_, answer, why) => {
  const it = net(answer);
  expect(await it.run()).toContain(why);
  expect(it.kept.size).toBe(0);
});

test("저장 공간이 모자라면 다시 받지 않고 그대로 알린다", async () => {
  const it = net();
  it.cache.put = async () => { throw new DOMException("full", "QuotaExceededError"); };
  expect(await it.run()).toContain("QuotaExceededError");
  expect(it.asked.length).toBeLessThanOrEqual(3);
});

test("모델 파일은 모두 한 판에 묶이고 크기와 확인값이 있다", () => {
  const parts = Object.values(PARTS);
  expect(new Set(parts.map((p) => p.url.match(/resolve\/([0-9a-f]{40})\//)![1])).size).toBe(1);
  expect(parts.every((p) => /^[0-9a-f]{64}$/.test(p.sha256))).toBe(true);
  expect(parts.reduce((sum, p) => sum + p.bytes, 0)).toBe(398_652_950);
});

test("비었거나 짧거나 숫자가 아닌 소리는 쓰지 않는다", () => {
  expect(soundOf(new Float32Array([0, 1, 2]), 2)).toEqual(new Float32Array([0, 1]));
  for (const [made, samples] of [[[], 1], [[1], 0], [[1], NaN], [[1], 2], [[1, NaN], 2], [[Infinity, 1], 2]] as const) {
    expect(() => soundOf(new Float32Array(made), samples)).toThrow();
  }
});

test("말 앞뒤의 빈 소리는 0.05초만 남기고, 말 가운데의 쉼은 그대로 둔다", () => {
  const rate = 1_000;
  const quiet = (n: number) => Array<number>(n).fill(0.001);
  const word = [0.02, -0.3, 0.2, -0.02];
  const middle = [...word, ...quiet(300), ...word];
  const sound = trimmed(Float32Array.from([...quiet(550), ...middle, ...quiet(700)]), rate);
  expect(sound).toEqual(Float32Array.from([...quiet(50), ...middle, ...quiet(50)]));
  // 자를 것이 없거나 모자라면 그대로다.
  expect(trimmed(Float32Array.from(middle), rate)).toEqual(Float32Array.from(middle));
  expect(trimmed(Float32Array.from(quiet(10)), rate)).toEqual(Float32Array.from(quiet(10)));
});
