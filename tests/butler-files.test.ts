import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { PARTS, soundOf, store } from "../src/shared/butler-files";

const body = new Uint8Array(300_000).map((_, i) => i * 7);
const good = { url: "https://huggingface.co/a/b.onnx", bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };

/** 실제 Cache처럼 본문을 끝까지 읽은 뒤에만 저장한다. */
async function keep(response: Response, source = good) {
  const kept = new Map<string, number>();
  let got = 0;
  const put = async (url: RequestInfo | URL, r: Response) => void kept.set(String(url), (await r.arrayBuffer()).byteLength);
  const error = await store({ put }, source, (n) => { got += n; }, async () => response).then(() => null, String);
  return { error, kept: [...kept.values()], got };
}
const inChunks = (bytes: Uint8Array<ArrayBuffer>, broken = false) => new ReadableStream({
  start(out) {
    for (let i = 0; i < bytes.length; i += 65_536) out.enqueue(bytes.slice(i, i + 65_536));
    if (broken) out.error(new TypeError("network lost")); else out.close();
  },
});

test("나눠 온 파일도 크기와 확인값이 맞으면 저장한다", async () => {
  expect(await keep(new Response(inChunks(body)))).toEqual({ error: null, kept: [body.length], got: body.length });
});

test.each([
  ["404", new Response("x", { status: 404 }), "status"],
  ["일부만 온 206", new Response(body, { status: 206 }), "status"],
  ["200으로 온 로그인 화면", new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } }), "html"],
  ["잘린 파일", new Response(body.slice(0, -1)), "size"],
  ["더 긴 파일", new Response(new Uint8Array(400_000)), "size"],
  ["크기는 같고 한 글자가 다른 파일", new Response(body.with(5, 0)), "hash"],
  ["받다가 끊긴 연결", new Response(inChunks(body.slice(0, 200_000), true)), "network lost"],
])("%s는 저장하지 않는다", async (_, response, why) => {
  const { error, kept } = await keep(response);
  expect(error).toContain(why);
  expect(kept).toEqual([]);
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
