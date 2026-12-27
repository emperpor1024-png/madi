import wasm from "virtual:ort-wasm";
import { INTERRUPTED, tongueOf } from "../shared/butler";
import { isKept, PARTS, type File, type Source } from "../shared/butler-files";
import { api } from "./api";
import type { FromWorker, ToWorker } from "./butler-worker";

const FILES: Record<File, Source> = { wasm: { url: new URL(wasm, location.href).href }, ...PARTS };
const CACHE = "madi-butler-v2";
const KEY = "madi-butler";
/** 켜는 동안에만 남긴다. 다음에 열었을 때 남아 있으면 켜다가 앱이 꺼진 것이다. */
const STARTING = "madi-butler-starting";
/** 한 번이라도 켜졌으면 남긴다. 받은 것이 사라졌을 때 말없이 다시 받지 않으려고 본다. */
const HAD = "madi-butler-had";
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
/** 부르자마자 해야 하는 말은 켜질 때 미리 만들어 둔다. */
const kept = new Map<string, Promise<AudioBuffer | null>>();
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
    if (message.ms <= TOO_SLOW_MS) {
      become({ t: "on", ms: message.ms, gpu: message.gpu });
      void create(INTERRUPTED);
      return;
    }
    localStorage.removeItem(KEY);
    shut(`이 기기에서는 한마디에 ${(message.ms / 1000).toFixed(1)}초가 걸려 켜지 않았습니다.`);
  } else if (message.t === "made") {
    const done = waiting.get(message.id);
    if (!done) return;
    const sound = speaker!.createBuffer(1, message.sound.length, message.rate);
    sound.copyToChannel(message.sound, 0);
    done(sound);
    waiting.delete(message.id);
  } else if (message.id) {
    if (message.why !== "dropped") console.error("butler", message.why);
    waiting.get(message.id)?.(null);
    waiting.delete(message.id);
  } else {
    console.error("butler", message.why);
    api.butler({ result: "failed", why: message.why.slice(0, 200) });
    // 켜 둔 채로 두면 다음에 앱을 열 때 이동통신으로 말없이 다시 받기 시작한다.
    if (!localStorage.getItem(HAD)) localStorage.removeItem(KEY);
    shut(/Error: (html|size|hash) /.test(message.why) ? "받은 파일이 올바르지 않아 저장하지 않았습니다. 다른 와이파이에서 다시 눌러 주세요."
      : /Quota/.test(message.why) ? "저장 공간이 모자라 멈췄습니다. 공간을 비우고 다시 눌러 주세요."
      : /Error: (network|status) /.test(message.why) ? "연결이 끊겨 멈췄습니다. 받은 데까지는 남아 있으니 다시 누르면 이어서 받습니다."
      : "목소리를 켜지 못했습니다. 연결과 남은 저장 공간을 확인하고 다시 눌러 주세요.");
  }
}

function create(text: string): Promise<AudioBuffer | null> {
  const keep = text === INTERRUPTED;
  const before = kept.get(text);
  if (before) return before;
  const making = new Promise<AudioBuffer | null>((done) => {
    const id = ++last;
    waiting.set(id, done);
    worker!.postMessage({ t: "make", id, text, tongue: tongueOf(text), keep } satisfies ToWorker);
  });
  if (keep) {
    kept.set(text, making);
    void making.then((sound) => { if (!sound) kept.delete(text); });
  }
  return making;
}

function open() {
  if (worker) return;
  become({ t: "getting", bytes: 0 });
  worker = new Worker(new URL("./butler-worker.ts", import.meta.url), { type: "module" });
  const mine = worker;
  // 끈 뒤에 늦게 온 말은 듣지 않는다.
  worker.onmessage = ({ data }: MessageEvent<FromWorker>) => { if (worker === mine) hear(data); };
  worker.onerror = (e) => hear({ t: "failed", why: e.message });
  worker.postMessage({ t: "load", files: FILES, cache: CACHE } satisfies ToWorker);
}

export const butler = {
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
      return shut("지난번에 켜다가 앱이 꺼졌습니다. 이 기기에는 버거울 수 있어 꺼 두었습니다.");
    }
    if (!localStorage.getItem(HAD)) return open();
    // 저장 공간이 모자라면 브라우저가 지우기도 한다. 이동통신으로 400MB를 말없이 다시 받지 않는다.
    void caches.open(CACHE).then((cache) => isKept(cache, PARTS.vector)).then((kept) => {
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
    return sentences.map(create);
  },
  /** 소리를 냈으면 true */
  async play(making: Promise<AudioBuffer | null> | undefined, still: () => boolean): Promise<boolean> {
    const sound = making && await Promise.race([making, new Promise<null>((done) => setTimeout(done, PATIENCE_MS, null))]);
    if (!sound || !still()) return false;
    return new Promise<boolean>((done) => {
      const source = playing = speaker!.createBufferSource();
      source.buffer = sound;
      source.connect(speaker!.destination);
      // 전화가 와서 소리가 멈추면 끝났다는 신호가 오지 않는다.
      // 그대로 두면 통화가 끝난 뒤 옛 말이 이어서 나오므로 소리도 끊는다.
      const limit = setTimeout(() => { source.onended = null; source.stop(); done(speaker!.state === "running"); }, sound.duration * 1000 + 2_000);
      source.onended = () => { clearTimeout(limit); done(true); };
      source.start();
    });
  },
  stop() {
    worker?.postMessage({ t: "drop", upTo: last } satisfies ToWorker);
    playing?.stop();
    playing = undefined;
  },
};

// 켜는 중에 스스로 닫은 것은 꺼진 것으로 치지 않는다.
addEventListener("pagehide", () => localStorage.removeItem(STARTING));
