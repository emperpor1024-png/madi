import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** 시험이 정한 때에 열리는 iPhone 마이크 */
let asked: ((stream: unknown) => void)[] = [];
let live = 0;
const session = { type: "auto" };
const stream = () => {
  live++;
  let on = true;
  const track = { muted: false, enabled: true, onended: null, stop() { if (on) live--; on = false; } };
  return { getTracks: () => [track], getAudioTracks: () => [track] };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  [asked, live] = [[], 0];
  const getUserMedia = () => new Promise((open) => asked.push(open));
  class Recorder {
    static isTypeSupported = () => true;
    state = "inactive"; mimeType = "audio/mp4"; onstop?: () => void;
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.onstop?.(); }
  }
  const node = { connect() {}, disconnect() {} };
  vi.stubGlobal("window", { MediaRecorder: Recorder });
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("AudioContext", class {
    state = "running";
    createAnalyser() { return { fftSize: 8, getFloatTimeDomainData() {} }; }
    createMediaStreamSource() { return node; }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5, mediaDevices: { getUserMedia }, audioSession: session });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("location", { href: "https://madi.test/" });
  vi.stubGlobal("addEventListener", () => undefined);
  vi.stubGlobal("fetch", async () => new Response("{}"));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function opened() {
  const { openEar } = await import("../src/web/voice");
  const opening = openEar({ onLevel() {}, onSpeech() {}, onHeard() {}, onEnd() {} });
  await vi.advanceTimersByTimeAsync(0);
  asked.shift()!(stream());
  const ear = await opening;
  ear.open(true);
  return ear;
}
/** 마이크를 놓고, 소리를 내도 될 때까지 걸린 시간 */
async function timed(work: Promise<void>) {
  const from = Date.now();
  let took = -1;
  void work.then(() => { took = Date.now() - from; });
  await vi.advanceTimersByTimeAsync(2_000);
  return took;
}

test("iPhone은 마이크를 놓을 때마다 스피커로 바뀌는 시간을 새로 기다린다", async () => {
  const ear = await opened();
  expect(await timed(ear.release())).toBe(450);
  // 미리 놓아둔 지 오래됐으면 더 기다리지 않는다.
  expect(await timed(ear.release())).toBe(0);
  for (let i = 0; i < 2; i++) {
    ear.open(true, "talk");
    await vi.advanceTimersByTimeAsync(0);
    asked.shift()!(stream());
    await vi.advanceTimersByTimeAsync(5_000);
    expect([live, session.type]).toEqual([1, "play-and-record"]);
    // 생각하는 동안 미리 놓고 0.2초 뒤에 답이 왔으면 남은 만큼만 기다린다.
    void ear.release();
    await vi.advanceTimersByTimeAsync(200);
    expect(await timed(ear.release())).toBe(250);
    expect([live, session.type]).toEqual([0, "playback"]);
  }
  ear.close();
});

test("마이크를 다시 여는 도중에 말하게 되면, 다 열린 뒤에 놓고 말한다", async () => {
  const ear = await opened();
  await timed(ear.release());
  ear.open(true, "talk");
  const release = ear.release();
  await vi.advanceTimersByTimeAsync(300);
  asked.shift()!(stream());
  expect(await timed(release)).toBe(450);
  expect([live, session.type]).toEqual([0, "playback"]);
  ear.close();
});

test("마이크가 다시 열리지 않아도 대답은 막히지 않는다", async () => {
  const ear = await opened();
  await timed(ear.release());
  ear.open(true, "talk");
  const from = Date.now();
  const release = ear.release().then(() => Date.now() - from);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await release).toBe(1_500);
  // 뒤늦게 열린 마이크는 바로 놓는다.
  asked.shift()!(stream());
  await vi.advanceTimersByTimeAsync(0);
  expect([live, session.type]).toEqual([0, "playback"]);
  // 다음에는 다시 열 수 있다.
  ear.open(true, "talk");
  await vi.advanceTimersByTimeAsync(0);
  asked.shift()!(stream());
  await vi.advanceTimersByTimeAsync(0);
  expect(live).toBe(1);
  ear.close();
});
