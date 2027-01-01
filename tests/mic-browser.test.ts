import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, expect, test } from "vitest";
import worker from "../src/server/index";
import { LLM_KEY, OWNER, startHarness } from "./support/harness";

// 빌드한 화면을 진짜 브라우저에서 iPhone인 것처럼 열어 본다. 빌드나 브라우저가 없는 곳에서는 건너뛴다. GitHub에서는 늘 돈다.
const CHROME = ["/opt/pw-browsers/chromium", "/usr/bin/google-chrome"].find(existsSync);
const ready = !!CHROME && existsSync("dist/index.html");
if (process.env.CI && !ready) throw new Error("브라우저 시험에는 npm run build와 Chrome이 있어야 합니다.");

const PORT = 8798;
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png", wav: "audio/wav", m4a: "audio/mp4" };
let h: Awaited<ReturnType<typeof startHarness>>;
let server: Server;
let browser: Browser;
let page: Page;
/** 말소리를 보낸 주소 */
const sent: string[] = [];

/** 0.6초 말하고 0.9초 쉬기를 되풀이하는 마이크 소리 */
function voice(): string {
  const rate = 48_000;
  const samples = Int16Array.from({ length: rate * 1.5 }, (_, i) => (i < rate * 0.6 ? 12_000 * Math.sin((2 * Math.PI * 220 * i) / rate) : 0));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + samples.byteLength, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36); head.writeUInt32LE(samples.byteLength, 40);
  const file = join(tmpdir(), "madi-voice.wav");
  writeFileSync(file, Buffer.concat([head, Buffer.from(samples.buffer)]));
  return file;
}

beforeAll(async () => {
  if (!ready) return;
  h = await startHarness();
  h.state.speech = "";
  server = createServer(async (request, response) => {
    const url = new URL(request.url!, `http://localhost:${PORT}`);
    if (!url.pathname.startsWith("/api")) {
      const file = url.pathname !== "/" && existsSync(`dist${url.pathname}`) ? `dist${url.pathname}` : "dist/index.html";
      return void response.writeHead(200, { "content-type": TYPES[file.split(".").pop()!] ?? "application/octet-stream" }).end(readFileSync(file));
    }
    const body: Buffer[] = [];
    for await (const part of request) body.push(part as Buffer);
    const answer = await worker.fetch(
      new Request(url, { method: request.method, headers: request.headers as Record<string, string>, body: body.length ? Buffer.concat(body) : undefined }),
      h.env, { waitUntil() {}, passThroughOnException() {}, props: {} } as never,
    );
    response.writeHead(answer.status, [...answer.headers].flat());
    response.end(Buffer.from(await answer.arrayBuffer()));
  }).listen(PORT);
  browser = await chromium.launch({
    executablePath: CHROME,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${voice()}`, "--autoplay-policy=no-user-gesture-required"],
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "ko-KR", serviceWorkers: "block", permissions: ["microphone"],
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)",
  });
  page = await context.newPage();
  page.on("request", (r) => {
    const url = new URL(r.url());
    const mode = /\/voice\/(awake|call)$/.exec(url.pathname)?.[1];
    if (mode) sent.push([mode, url.searchParams.get("after"), url.searchParams.has("doubt") && "doubt"].filter(Boolean).join(" "));
  });
  await page.addInitScript(() => {
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const streams: MediaStream[] = ((window as never as { streams: MediaStream[] }).streams = []);
    navigator.mediaDevices.getUserMedia = async (want) => { const stream = await open(want); streams.push(stream); return stream; };
  });
  await page.goto(`http://localhost:${PORT}/#access_token=${await h.supabase.sign(OWNER.id, 3600)}&refresh_token=r&type=recovery`);
  await page.waitForSelector(".provider");
  await page.evaluate((key) => fetch("/api/providers/groq/key", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }) }), LLM_KEY);
  await page.goto(`http://localhost:${PORT}/#/`);
  await page.reload();
  await page.waitForSelector(".hands-free");
  await page.locator("body").tap();
}, 60_000);

afterAll(async () => {
  if (!ready) return;
  await browser?.close();
  server?.close();
  await h?.stop();
});

const talk = () => page.locator(".talk");
const shown = () => page.locator("[role=status]").first().textContent();
/** 마이크가 밖에서 끊긴 것처럼 한다. */
const drop = () => page.evaluate(() => {
  for (const track of (window as never as { streams: MediaStream[] }).streams.at(-1)!.getTracks()) {
    const ended = track.onended;
    track.stop();
    ended?.call(track, new Event("ended"));
  }
});
async function call() {
  h.state.speech = "자비스";
  await talk().waitFor({ timeout: 20_000 });
  h.state.speech = "";
}
const next = async () => { const from = sent.length; await expect.poll(() => sent.length, { timeout: 10_000 }).toBeGreaterThan(from); return sent[from]; };

test.skipIf(!ready)("이어 듣다가 마이크가 끊기면 화면을 둔 채 다시 듣고, 거듭 끊기면 접는다", async () => {
  await call();
  await page.waitForSelector("text=네, 말씀하세요", { timeout: 9_000 });
  await drop();
  expect(await next()).toBe("awake ended");

  // 10초 안에 또 끊기면 쉬었다가 처음부터 부르기를 기다린다.
  await page.waitForSelector(".hands-free", { timeout: 10_000 });
  await call();
  await page.waitForSelector("text=네, 말씀하세요", { timeout: 9_000 });
  await drop();
  await expect.poll(async () => await talk().count() === 0 && await shown(), { timeout: 5_000 }).toContain("마이크가 끊겨");
  expect(await next()).toBe("call ended");
}, 60_000);

test.skipIf(!ready)("부르자마자 닫으면 한동안 더 까다롭게 듣는다", async () => {
  await call();
  await page.locator("text=닫기").tap();
  expect(await next()).toBe("call tap doubt");
}, 40_000);
