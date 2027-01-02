import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, expect, test } from "vitest";
import worker from "../src/server/index";
import { LLM_KEY, OWNER, startHarness } from "../tests/support/harness";

// 빌드한 화면을 진짜 브라우저에서 iPhone인 것처럼 열어 본다. 빌드나 브라우저가 없는 곳에서는 건너뛴다. GitHub에서는 늘 돈다.
const CHROME = ["/opt/pw-browsers/chromium", "/usr/bin/google-chrome"].find(existsSync);
const ready = !!CHROME && existsSync("dist/index.html");
if (process.env.CI && !ready) throw new Error("브라우저 시험에는 npm run build와 Chrome이 있어야 합니다.");

const PORT = 8797;
const TYPES: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", png: "image/png", wav: "audio/wav", m4a: "audio/mp4" };
let h: Awaited<ReturnType<typeof startHarness>>;
let server: Server;
let browser: Browser;
let page: Page;
/** 말소리를 보낸 주소 */
const sent: string[] = [];
const asked: string[] = [];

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
    // 줄인 파일은 올리기 전이라 여기서 준다.
    const piece = /^\/api\/butler\/light\/(\w+)\/(\d+)$/.exec(url.pathname);
    if (piece) {
      const name = { duration: "duration_predictor.onnx", text: "text_encoder.onnx", vector: "vector_estimator.onnx", sound: "vocoder.onnx" }[piece[1]!];
      asked.push(piece[1]!);
      return void response.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(`pieces/${name}.${piece[2]}`));
    }
    if (/\/api\/(butler|sound)$/.test(url.pathname)) { let text = ""; for await (const part of request) text += part; console.log(url.pathname, text); return void response.writeHead(200, { "content-type": "application/json" }).end("{}"); }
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
  // 작은 세 파일은 원래대로 Hugging Face에서 받는다.
  page.on("console", (m) => console.log("화면:", m.text().slice(0, 200)));
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.hostname.includes("huggingface")) console.log("밖으로", url.href);
    const mode = /\/voice\/(awake|call)$/.exec(url.pathname)?.[1];
    if (mode) sent.push([mode, url.searchParams.get("after"), url.searchParams.has("doubt") && "doubt"].filter(Boolean).join(" "));
  });
  await page.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...a) { console.log("소리 냄", this.buffer?.duration.toFixed(2), "초"); return start.apply(this, a as []); };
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


/** 화면을 그리는 프로세스 가운데 가장 큰 것의 메모리(MB) */
const mb = () => { try { return Math.max(...execSync("ps -eo rss,args | grep -- --type=renderer | grep -v grep").toString().trim().split("\n").map((l) => parseInt(l))) / 1000 | 0; } catch { return 0; } };

test("iPhone처럼 연 화면에서 줄인 판을 받아 켜고 말한다", async () => {
  await page.goto(`http://localhost:${PORT}/#/settings`);
  const head = page.locator(".head", { hasText: "집사 목소리" });
  console.log("켜기 전", mb(), "MB");
  let peak = 0;
  const watch = setInterval(() => { peak = Math.max(peak, mb()); }, 250);
  const since = Date.now();
  await head.getByText("받아서 켜기").tap();
  await head.getByText("켜짐").waitFor({ timeout: 45_000 }).catch(async (e) => { console.log(await head.textContent(), await page.locator(".hint").allTextContents()); throw e; });
  console.log("켜짐", Date.now() - since, "ms, 지금", mb(), "MB, 가장 클 때", peak, "MB", (await page.locator(".hint").allTextContents()).find((t) => t.includes("만드는 데")));
  const files = asked.length;
  peak = 0;
  await head.getByText("들어 보기").tap();
  await page.waitForTimeout(12_000);
  await page.screenshot({ path: "/tmp/x.png" });
  console.log("말한 뒤", mb(), "MB, 가장 클 때", peak, "MB");
  peak = 0;
  await page.goto(`http://localhost:${PORT}/#/`);
  await page.reload();
  const again = Date.now();
  await page.waitForSelector(".hands-free");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("madi-butler-light-starting")), { timeout: 30_000, interval: 100 }).toBe("1");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("madi-butler-light-starting")), { timeout: 30_000, interval: 100 }).toBeNull();
  clearInterval(watch);
  console.log("다시 열어 켜짐", Date.now() - again, "ms, 가장 클 때", peak, "MB", await page.evaluate(() => localStorage.getItem("madi-butler-light")));
  expect([asked.length, await page.evaluate(() => localStorage.getItem("madi-butler-light"))]).toEqual([files, "on"]);
}, 150_000);
