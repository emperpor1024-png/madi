import wasm from "virtual:ort-wasm";
import lightWasm from "virtual:ort-wasm-light";
import { tongueOf } from "../shared/butler";
import { isKept, LIGHT_PARTS, PARTS, type File, type Part, type Source } from "../shared/butler-files";
import { api } from "./api";
import { onIphone } from "./device";
import type { FromWorker, ToWorker } from "./butler-worker";

/** iPhone은 원래 판을 올리다가 화면이 통째로 꺼졌다(2026-12-27 실제 기기). 줄인 판만 쓴다. */
const light = onIphone;
const parts = light ? LIGHT_PARTS : PARTS;
const FILES: Record<File, Source> = { wasm: { url: new URL(light ? lightWasm : wasm, location.href).href }, ...parts };
for (const part of Object.keys(parts) as Part[]) FILES[part] = { ...parts[part], relay: new URL(`/api/butler/${light ? "light" : "full"}/${part}`, location.href).href };
const CACHE = light ? "madi-butler-light-v1" : "madi-butler-v2";
const KEY = light ? "madi-butler-light" : "madi-butler";
/** 켜거나 소리를 만드는 동안에만 남긴다. 다음에 열었을 때 남아 있으면 그러다가 앱이 꺼진 것이다. */
const STARTING = `${KEY}-starting`;
/** 한 번이라도 켜졌으면 남긴다. 받은 것이 사라졌을 때 말없이 다시 받지 않으려고 본다. */
const HAD = `${KEY}-had`;
/** 짧은 한마디에 이보다 오래 걸리면 기기 목소리가 낫다. */
const TOO_SLOW_MS = 2_500;
/** 한 문장을 이만큼 기다려도 안 나오면 기기 목소리로 읽는다. */
const PATIENCE_MS = 4_000;

export type ButlerState = { t: "off"; why?: string } | { t: "getting"; bytes: number } | { t: "starting" } | { t: "on"; ms: number; gpu: boolean };

let state: ButlerState = { t: "off" };
let worker: Worker | undefined;
let speaker: AudioContext | undefined;
let playing: AudioBufferSourceNode | undefined;
let last = 0;
const waiting = new Map<number, (sound: AudioBuffer | null) => void>();
const watchers = new Set<(state: ButlerState) => void>();

/** 받는 동안 화면이 꺼지면 iPhone이 받기를 멈춘다. */
let awake: Promise<{ release(): Promise<void> } | undefined> | undefined;
function keepAwake(on: boolean) {
  if (on) awake ??= navigator.wakeLock?.request("screen").catch(() => undefined);
  else {
    void awake?.then((lock) => lock?.release());
    awake = undefined;
  }
}

function become(next: ButlerState) {
  state = next;
  if (next.t === "on" || next.t === "off") keepAwake(false);
  watchers.forEach((watch) => watch(next));
}

function shut(why?: string) {
  localStorage.removeItem(STARTING);
  worker?.terminate();
  worker = undefined;
  waiting.forEach((done) => done(null));
  waiting.clear();
  become({ t: "off", why });
}

function hear(message: FromWorker) {
  if (message.t === "got") become({ t: "getting", bytes: (state.t === "getting" ? state.bytes : 0) + message.bytes });
  else if (message.t === "starting") { localStorage.setItem(STARTING, "1"); become({ t: "starting" }); }
  else if (message.t === "ready") {
    localStorage.removeItem(STARTING);
    localStorage.setItem(HAD, "1");
    api.butler({ result: message.ms <= TOO_SLOW_MS ? "on" : "slow", ms: message.ms, gpu: message.gpu });
    if (message.ms <= TOO_SLOW_MS) return become({ t: "on", ms: message.ms, gpu: message.gpu });
    localStorage.removeItem(KEY);
    shut(`이 기기에서는 한마디에 ${(message.ms / 1000).toFixed(1)}초가 걸려 켜지 않았습니다.`);
  } else if (message.t === "made") {
    const done = waiting.get(message.id);
    waiting.delete(message.id);
    idle();
    if (!done) return;
    const sound = speaker!.createBuffer(1, message.sound.length, message.rate);
    sound.copyToChannel(message.sound, 0);
    done(sound);
  } else if (message.id) {
    if (message.why !== "dropped") console.error("butler", message.why);
    waiting.get(message.id)?.(null);
    waiting.delete(message.id);
    idle();
  } else {
    console.error("butler", message.why);
    api.butler({ result: "failed", why: message.why.slice(0, 200) });
    // 켜 둔 채로 두면 다음에 앱을 열 때 이동통신으로 말없이 다시 받기 시작한다.
    if (!localStorage.getItem(HAD)) localStorage.removeItem(KEY);
    shut(/Error: (html|size|hash) /.test(message.why) ? "받은 파일이 올바르지 않아 저장하지 않았습니다. 다른 와이파이에서 다시 눌러 주세요."
      : /Quota/.test(message.why) ? "저장 공간이 모자라 멈췄습니다. 공간을 비우고 다시 눌러 주세요."
      : /Error: status /.test(message.why) ? "목소리 파일을 주는 서버가 거절했습니다. 잠시 뒤 다시 누르면 받은 데서 이어서 받습니다."
      : /Error: network /.test(message.why) ? "연결이 끊겨 멈췄습니다. 받은 데까지는 남아 있으니 다시 누르면 이어서 받습니다."
      : "목소리를 켜지 못했습니다. 연결과 남은 저장 공간을 확인하고 다시 눌러 주세요.");
  }
}

/** 만들 것이 없으면 표시를 지운다. */
const idle = () => { if (!waiting.size) localStorage.removeItem(STARTING); };

const create = (text: string, first: boolean) => new Promise<AudioBuffer | null>((done) => {
  const id = ++last;
  waiting.set(id, done);
  localStorage.setItem(STARTING, "1");
  worker!.postMessage({ t: "make", id, text, tongue: tongueOf(text), first } satisfies ToWorker);
});

function open() {
  if (worker) return;
  become({ t: "getting", bytes: 0 });
  worker = new Worker(new URL("./butler-worker.ts", import.meta.url), { type: "module" });
  const mine = worker;
  // 끈 뒤에 늦게 온 말은 듣지 않는다.
  worker.onmessage = ({ data }: MessageEvent<FromWorker>) => { if (worker === mine) hear(data); };
  worker.onerror = (e) => { if (worker === mine) hear({ t: "failed", why: e.message }); };
  worker.postMessage({ t: "load", files: FILES, cache: CACHE, light } satisfies ToWorker);
}

export const butler = {
  /** 받을 크기(MB) */
  size: Math.round(Object.values(parts).reduce((sum, { bytes }) => sum + bytes, 0) / 1e6),
  now: () => state,
  watch(watch: (state: ButlerState) => void) {
    watchers.add(watch);
    return () => void watchers.delete(watch);
  },
  /** 켜 두었으면 앱을 열 때 미리 준비한다. */
  wake() {
    butler.prime();
    if (worker || localStorage.getItem(KEY) !== "on") return;
    if (localStorage.getItem(STARTING)) {
      localStorage.removeItem(KEY);
      api.butler({ result: "crashed" });
      return shut("지난번에 이 목소리를 쓰다가 앱이 꺼졌습니다. 이 기기에는 버거울 수 있어 꺼 두었습니다.");
    }
    if (!localStorage.getItem(HAD)) return open();
    // 저장 공간이 모자라면 브라우저가 지우기도 한다. 이동통신으로 수백 MB를 말없이 다시 받지 않는다.
    void caches.open(CACHE).then((cache) => isKept(cache, FILES.vector)).then((kept) => {
      if (worker || localStorage.getItem(KEY) !== "on") return;
      if (kept) return open();
      localStorage.removeItem(KEY);
      shut("받아 둔 목소리를 브라우저가 지웠습니다. 와이파이에서 다시 받아 주세요.");
    });
  },
  turnOn() {
    localStorage.setItem(KEY, "on");
    localStorage.removeItem(STARTING);
    void navigator.storage?.persist?.();
    keepAwake(true);
    butler.prime();
    void caches.delete("madi-butler-v1");
    open();
  },
  async turnOff() {
    localStorage.removeItem(KEY);
    localStorage.removeItem(HAD);
    butler.stop();
    shut();
    await caches.delete(CACHE);
  },
  /** 화면을 누른 순간에 불러야 소리를 낼 수 있다. */
  prime() {
    if (localStorage.getItem(KEY) !== "on") return;
    speaker ??= new AudioContext();
    void speaker.resume();
  },
  /** 마이크를 놓으면 iPhone이 소리 길을 잠깐 닫는다. 다시 열릴 때까지 잠깐 기다린다. */
  async ready() {
    if (state.t !== "on" || !speaker || speaker.state === "running") return;
    await Promise.race([speaker.resume().catch(() => undefined), new Promise((done) => setTimeout(done, 500))]);
  },
  /** 문장마다 소리를 미리 만들기 시작한다. 쓸 수 없으면 빈 배열이다. */
  make(sentences: string[]): Promise<AudioBuffer | null>[] {
    if (state.t !== "on" || speaker?.state !== "running") return [];
    return sentences.map((text, i) => create(text, i === 0));
  },
  /** 끝까지 냈다는 신호를 받았을 때만 true. 멈추라고 해서 멈춘 것도 끝난 것으로 온다. */
  async play(making: Promise<AudioBuffer | null> | undefined, still: () => boolean, started?: () => void): Promise<boolean> {
    const sound = making && await Promise.race([making, new Promise<null>((done) => setTimeout(done, PATIENCE_MS, null))]);
    if (!sound || !still()) return false;
    return new Promise<boolean>((done) => {
      const source = playing = speaker!.createBufferSource();
      source.buffer = sound;
      source.connect(speaker!.destination);
      // 전화가 와서 소리가 멈추면 끝났다는 신호가 오지 않는다.
      // 그대로 두면 통화가 끝난 뒤 옛 말이 이어서 나오므로 소리도 끊는다.
      const limit = setTimeout(() => { source.onended = null; source.stop(); done(false); }, sound.duration * 1000 + 2_000);
      source.onended = () => { clearTimeout(limit); done(true); };
      source.start();
      started?.();
    });
  },
  stop() {
    worker?.postMessage({ t: "drop", upTo: last } satisfies ToWorker);
    playing?.stop();
    playing = undefined;
  },
};

/** iPhone에 남은 원래 판의 표시와 받아 둔 400MB를 지운다. */
if (light) {
  for (const key of ["madi-butler", "madi-butler-had", "madi-butler-starting"]) localStorage.removeItem(key);
  for (const name of ["madi-butler-v2", "madi-butler-v1"]) void globalThis.caches?.delete(name).catch(() => undefined);
}

// 켜는 중에 스스로 닫은 것은 꺼진 것으로 치지 않는다.
addEventListener("pagehide", () => localStorage.removeItem(STARTING));
