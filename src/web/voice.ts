import { openingOf, piecesOf, tongueOf } from "../shared/butler";
import { butler } from "./butler";
import { onIphone } from "./device";
import greeting from "./sounds/greeting.m4a";
import interrupted from "./sounds/interrupted.m4a";

export const canRecord = !!navigator.mediaDevices?.getUserMedia && "MediaRecorder" in window;

const microphone = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch((error: Error) => {
  throw new Error(error.name === "NotAllowedError" ? "마이크가 막혀 있습니다. 브라우저의 사이트 설정에서 마이크를 허용해 주세요." : "마이크를 쓸 수 없습니다.");
});

/** iPhone은 마이크를 켜면 기기 목소리를 아주 작게 하거나 없앤다. 들을 때와 말할 때를 나눠 알려 준다. */
function useSession(type: "playback" | "play-and-record") {
  const session = (navigator as { audioSession?: { type: string } }).audioSession;
  try { if (onIphone && session) session.type = type; } catch { /* 이 브라우저가 고르는 대로 둔다. */ }
}

/** 마이크를 놓은 뒤 iPhone이 소리 길을 스피커로 되돌리는 데 걸리는 시간 */
const ROUTE_MS = 450;
/** 말하려는데 마이크를 다시 여는 중이면 이만큼까지 기다린다. */
const RENEW_MS = 1_500;

const recordType = () => ["audio/mp4", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t));

function meterOf(stream: MediaStream) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  let source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  void context.resume();
  const samples = new Float32Array(analyser.fftSize);
  return {
    context,
    listen(next: MediaStream) {
      source.disconnect();
      source = context.createMediaStreamSource(next);
      source.connect(analyser);
    },
    level() {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
    },
  };
}

/** 말소리 앞부분이 잘리지 않게 늘 녹음하고, 조용하면 이만큼마다 버리고 새로 시작한다. */
const FRESH_MS = 2_500;
const SHORT_PAUSE_MS = 300;
const TALK_PAUSE_MS = 500;
/** 시키는 말을 막 꺼냈을 때는 생각하며 멈추기도 하니 조금 더 기다린다. */
const STARTING_PAUSE_MS = 700;
const STARTED_MS = 1_000;
const MIN_SPEECH_MS = 250;
/** 부르지 않았는데 이만큼 쉬지 않고 이어지는 소리는 텔레비전 같은 것이라 버린다. */
const MAX_SPEECH_MS = 20_000;
/** 부른 뒤에 시키는 말은 길어도 듣고, 여기까지 오면 버리지 않고 넘긴다. */
const MAX_TALK_MS = 60_000;
/** 텔레비전처럼 계속 말소리가 나도 무료 한도(1분 20번)를 넘지 않게 한다. */
const MAX_PER_MINUTE = 15;
/** 대답하는 중에는 제 목소리가 새어 들어와 조용해지지 않기도 하니, 이만큼마다 끊어서 확인한다. */
const BREAK_IN_MS = 2_500;
/** 대답을 끊으려는 말을 듣느라 다음에 시킬 몫까지 쓰지 않게 남겨 둔다. */
const KEPT_FOR_TALK = 5;
/** 기기 목소리로 말하고 나면 iPhone이 마이크를 막아 둘 때가 있다. 이만큼 지나도 막혀 있으면 다시 연다. */
const MUTED_MS = 700;

export interface Ear {
  /** talk면 말이 끝났다고 보기까지 조금 더 기다린다. breakIn이면 대답하는 중에 부르는지만 듣는다. */
  open(on: boolean, listenFor?: "call" | "talk" | "breakIn"): void;
  close(): void;
  running(): boolean;
  /** iPhone이 마이크를 막아 두어 불러도 듣지 못하는지 */
  muted(): boolean;
  /** 말하기 전에 마이크를 완전히 놓는다. 다시 open하면 새로 연다. */
  release(): Promise<void>;
  resume(): void;
}

/** 마이크를 열어 두고 말소리가 날 때마다 그 한 토막을 넘긴다. */
export async function openEar(on: { onLevel(level: number): void; onSpeech(): void; onHeard(audio: Blob): void; onEnd(): void }): Promise<Ear> {
  useSession("play-and-record");
  let stream = await microphone();
  const type = recordType();
  const { context, level: measure, listen } = meterOf(stream);
  let mutedSince = 0;
  let renewing = false;
  let released = false;
  let releasedAt = 0;
  let renewal: Promise<void> | undefined;
  /** 여는 도중에 필요 없어진 마이크 */
  let unwanted = false;
  let open = false;
  let closed = false;
  let mode: "call" | "talk" | "breakIn" = "call";
  let quiet = 0.02;
  let sent: number[] = [];
  let recorder: MediaRecorder | null = null;
  let since = 0;
  let first = 0;
  let last = 0;

  /** 하던 녹음을 끝낸다. use가 참이면 넘기고 아니면 버린다. */
  const cut = (use: boolean) => {
    const done = recorder;
    recorder = null;
    if (!done || done.state === "inactive") return;
    const parts: Blob[] = [];
    done.ondataavailable = (e) => { if (use && e.data.size) parts.push(e.data); };
    done.onstop = () => { if (use && parts.length && !closed) on.onHeard(new Blob(parts, { type: done.mimeType.split(";")[0]! })); };
    done.stop();
  };
  const begin = () => {
    recorder = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32_000 });
    recorder.start();
    since = Date.now();
    first = last = 0;
  };

  const timer = setInterval(() => {
    if (!open || renewing || released || context.state !== "running") return;
    const now = Date.now();
    // 대답하는 중에 다시 열면 말이 끊길 수 있어, 다 말한 뒤에 연다.
    if (!stream.getAudioTracks()[0]?.muted || mode === "breakIn") mutedSince = 0;
    else if (!mutedSince) mutedSince = now;
    else if (now - mutedSince > MUTED_MS && !renewing) void renew();
    const level = measure();
    on.onLevel(level);
    const loud = level > Math.max(0.01, quiet * 3);
    // 주변이 시끄러워지면 기준도 천천히 따라 올라간다.
    quiet = Math.max(0.001, loud ? quiet * 1.003 : quiet * 0.9 + level * 0.1);
    if (loud) {
      if (!first) first = now;
      last = now;
      if (now - first > MIN_SPEECH_MS) on.onSpeech();
    }
    const talking = mode === "talk";
    const enough = mode === "breakIn" && first > 0 && now - first > BREAK_IN_MS;
    if (enough || (first && now - last > (!talking ? SHORT_PAUSE_MS : last - first < STARTED_MS ? STARTING_PAUSE_MS : TALK_PAUSE_MS))) {
      sent = sent.filter((t) => t > now - 60_000);
      const use = last - first >= MIN_SPEECH_MS && sent.length < MAX_PER_MINUTE - (mode === "breakIn" ? KEPT_FOR_TALK : 0);
      if (use) sent.push(now);
      cut(use);
      begin();
    } else if (first ? now - first > (talking ? MAX_TALK_MS : MAX_SPEECH_MS) : now - since > FRESH_MS) {
      cut(talking && first > 0);
      begin();
    }
  }, 50);

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    cut(false);
    stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    void context.close();
  };
  const watch = () => stream.getTracks().forEach((t) => { t.onended = () => { close(); on.onEnd(); }; });
  const renew = () => (renewal = reopen());
  const reopen = async () => {
    renewing = true;
    cut(false);
    stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    try {
      useSession("play-and-record");
      stream = await microphone();
      if (closed) return stream.getTracks().forEach((t) => t.stop());
      if (unwanted) {
        stream.getTracks().forEach((t) => t.stop());
        useSession("playback");
        released = true;
        return;
      }
      released = false;
      void context.resume();
      listen(stream);
      watch();
      stream.getTracks().forEach((t) => { t.enabled = open; });
      if (open) begin();
    } catch {
      close();
      on.onEnd();
    } finally {
      renewing = false;
      mutedSince = 0;
      // 그사이 다시 듣기로 했으면 새로 연다.
      if (unwanted && open && !closed) void renew();
      unwanted = false;
    }
  };
  watch();
  return {
    open(value, listenFor = "call") {
      // 대답하는 중에 녹음하던 것에는 제 목소리가 섞여 있어, 듣는 까닭이 바뀌면 버리고 새로 시작한다.
      const restart = open && value && (mode === "breakIn") !== (listenFor === "breakIn");
      mode = listenFor;
      if (restart && !closed) { cut(false); begin(); }
      if (closed) return;
      if (released) { open = value; if (value && !renewing) void renew(); return; }
      if (open === value) return;
      open = value;
      stream.getTracks().forEach((t) => { t.enabled = value; });
      if (value) begin();
      else cut(false);
    },
    close,
    async release() {
      // 마이크를 다시 여는 도중이면 다 열린 뒤에 놓는다. 그냥 돌아가면 마이크가 켜진 채로 말해 들리지 않는다.
      if (renewing) {
        open = false;
        await Promise.race([renewal, new Promise((done) => setTimeout(done, RENEW_MS))]);
        // 아직도 안 열렸으면 기다리지 않고 말한다. 뒤늦게 열린 마이크는 renew가 놓는다.
        if (renewing) { unwanted = true; useSession("playback"); return; }
      }
      if (closed) return;
      if (!released) {
        released = true;
        releasedAt = Date.now();
        open = false;
        cut(false);
        stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
        useSession("playback");
      }
      // 생각하는 동안 미리 놓았으면 남은 만큼만 기다린다.
      const rest = releasedAt + ROUTE_MS - Date.now();
      if (rest > 0) await new Promise((done) => setTimeout(done, rest));
    },
    running: () => context.state === "running",
    muted: () => !!stream.getAudioTracks()[0]?.muted,
    resume: () => void context.resume(),
  };
}

let primed = false;
/** 무음 스위치가 켜져 있어도 말소리가 나게, 말하기 직전에 소리 없는 파일을 튼다. 한 번 눌러서 튼 것이라야 나중에 혼자 틀 수 있다. */
let opener: HTMLAudioElement | undefined;
function openSpeaker() {
  if (!onIphone) return;
  opener ??= new Audio();
  opener.src = "/silent.wav";
  void opener.play().catch(() => undefined);
}

/** 부르면 하는 대답 */
export const GREETING = "말씀하십시오.";
/** 대답하는 중에 부르면 하는 말 */
export const INTERRUPTED = "네, 말씀하세요.";
/** 주인이 고른 집사 목소리로 미리 만들어 둔 것이라 바로 나온다. */
const READY_MADE: Record<string, string> = { [GREETING]: greeting, [INTERRUPTED]: interrupted };
/** 처음 부를 때 받느라 늦지 않게 미리 받아 둔다. */
export const fetchReadyMade = () => Object.values(READY_MADE).forEach((file) => void fetch(file).catch(() => undefined));
export const isReadyMade = (text: string) => text in READY_MADE;
let endFile: (() => void) | undefined;
/** 파일로 만들어 둔 말을 낸다. 막혔으면 false */
function playFile(file: string, started?: () => void): Promise<boolean> {
  const player = opener ??= new Audio();
  player.src = file;
  return new Promise((resolve) => {
    const end = (heard: boolean) => { clearTimeout(limit); player.onended = player.onerror = null; endFile = undefined; resolve(heard); };
    const limit = setTimeout(() => { player.pause(); end(false); }, 3_000);
    player.onended = endFile = () => end(true);
    player.onerror = () => end(false);
    player.play().then(started, () => end(false));
  });
}
/** 눌러서 소리를 풀었는지. 아니면 iPhone은 대답을 소리 없이 넘긴다. */
export const soundReady = () => primed || !("speechSynthesis" in window);
/** iPhone은 누른 순간에 한 번 소리를 내 봐야 그 뒤로 혼자 말할 수 있다. 정말 풀렸을 때만 풀린 것으로 친다. */
export function prime() {
  butler.prime();
  if (soundReady()) return;
  openSpeaker();
  const test = new SpeechSynthesisUtterance("네");
  test.volume = 0;
  test.onstart = test.onend = () => { primed = true; };
  speechSynthesis.speak(test);
}

const LONGEST = 500;

/** 화면의 글을 소리로 읽을 말로 바꾼다. */
export function spoken(text: string): string {
  const plain = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "").replace(/[*_#`>]/g, "").replace(/\|/g, " ").replace(/^\s*-\s+/gm, "").replace(/[^\S\n]+/g, " ").trim();
  if (plain.length <= LONGEST) return plain;
  const cut = plain.slice(0, LONGEST);
  return `${cut.slice(0, Math.max(cut.lastIndexOf("다."), cut.lastIndexOf("\n"), LONGEST / 2) + 2).trim()} 나머지는 화면에 있습니다.`;
}

const VOICE_KEY = "madi-voice";
/** 기기마다 다른 한국어 남자 목소리의 이름. 앞의 것일수록 자연스럽다. */
const MALE = /민수|minsu|인준|injoon|현수|hyunsu|리드|reed|에디|eddy|로코|rocko|할아버지|grandpa/i;
const rank = (voice: SpeechSynthesisVoice) => {
  const found = MALE.exec(voice.name)?.[0];
  return found ? MALE.source.toLowerCase().indexOf(found.toLowerCase()) : Infinity;
};

/** 이 기기에 있는 한국어 목소리. 차분한 남자 목소리가 앞에 온다. */
export const voices = () => !("speechSynthesis" in window) ? [] : speechSynthesis.getVoices()
  .filter((v) => v.lang.replace("_", "-").startsWith("ko"))
  .sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
export const myVoice = () => {
  const saved = localStorage.getItem(VOICE_KEY);
  const all = voices();
  return all.find((v) => v.voiceURI === saved) ?? all[0];
};
export const saveVoice = (uri: string) => localStorage.setItem(VOICE_KEY, uri);

/** 목소리마다 원래 높이가 달라 따로 기억한다. */
const pitchKey = () => `madi-pitch:${myVoice()?.voiceURI ?? ""}`;
export const pitch = {
  /** 1이 그 목소리의 원래 높이다. 몇 Hz로 나는지는 기기마다 달라, 들어 보고 고치는 시작값이다. */
  mine: () => {
    const voice = myVoice();
    return Number(localStorage.getItem(pitchKey())) || (voice && MALE.test(voice.name) ? 0.95 : 0.6);
  },
  save: (value: number) => localStorage.setItem(pitchKey(), String(value)),
};

/** 기기 목소리로 읽을 때 문장 사이에 더 쉬는 시간. 끝에 쉬는 시간이 여기에 더해진다. */
const BREATH_MS = 150;
/** 집사 목소리는 앞뒤의 빈 소리를 잘라 냈으므로 여기서 다 쉰다. 남긴 0.1초와 더해 문장 사이는 0.5초쯤이 된다. */
const BUTLER_BREATH_MS = 400;
const BUTLER_COMMA_MS = 150;
let speaking = 0;

const linesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim()).flatMap(piecesOf).flatMap((s, i) => (i ? [s] : openingOf(s)));

/** 읽던 것을 멈춘다. */
export function hush() {
  speaking++;
  butler.stop();
  opener?.pause();
  endFile?.();
  window.speechSynthesis?.cancel();
}

/**
 * 한 문장씩 숨을 두고 다 읽을 때까지 기다린다. 소리가 막혀 한마디도 내지 못했으면 false다.
 * 문장마다 on.sentence를, 기기 목소리로 읽기 시작하기 전에 on.device를, 첫마디를 다시 해 보면 on.again을 부른다.
 */
export async function speak(text: string, on: { sentence?(sentence: string): void; device?(): Promise<void>; again?(): void; started?(): void } = {}): Promise<boolean> {
  if (!text) return true;
  hush();
  const mine = speaking;
  if (isReadyMade(text) && (await playFile(READY_MADE[text]!, on.started) || mine !== speaking)) return true;
  await butler.ready();
  if (mine !== speaking) return true;
  const sentences = linesOf(text);
  const made = butler.make(sentences);
  let device = false;
  for (const [i, sentence] of sentences.entries()) {
    if (i) await new Promise((done) => setTimeout(done, !made.length ? BREATH_MS : /[,、;:]$/.test(sentences[i - 1]!) ? BUTLER_COMMA_MS : BUTLER_BREATH_MS));
    if (mine !== speaking) return true;
    on.sentence?.(sentence);
    if (await butler.play(made[i], () => mine === speaking, i ? undefined : on.started)) continue;
    if (mine !== speaking || !("speechSynthesis" in window)) return true;
    // 늦거나 막혔으면 남은 문장은 기기 목소리로 읽는다. 문장마다 목소리가 오가지 않게 한다.
    if (made.length) { butler.stop(); made.length = 0; }
    if (!device) {
      device = true;
      await on.device?.();
      if (mine !== speaking) return true;
      openSpeaker();
    }
    // 화면을 눌러 소리를 풀었는데도 iPhone이 첫마디를 말없이 버릴 때가 있다. 한 번 더 해 본다.
    // 아직 누르지 않아 막힌 것이면 오래 기다려도 나오지 않으므로 바로 '소리로 듣기'를 보여 준다.
    const mayRetry = !i && primed;
    if (await say(sentence, mayRetry ? 2_000 : onIphone && !primed ? 1_000 : 3_000, i ? undefined : on.started)) { primed = true; continue; }
    if (mayRetry && mine === speaking) {
      on.again?.();
      openSpeaker();
      if (await say(sentence)) continue;
    }
    // 한 문장이 막혔다고 뒤를 조용히 빠뜨리지 않는다. 남은 것을 한 번에 이어 읽어 본다.
    if (i && mine === speaking) {
      await say(sentences.slice(i).join(" "));
    }
    return i > 0 || mine !== speaking;
  }
  return true;
}

/** 소리를 내지 못했으면 false */
function say(sentence: string, patience = 3_000, started?: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    const words = new SpeechSynthesisUtterance(sentence);
    const tongue = tongueOf(sentence);
    if (tongue === "en" || tongue === "ja") words.lang = tongue === "en" ? "en-GB" : "ja-JP";
    else {
      words.lang = "ko-KR";
      const voice = myVoice();
      if (voice) words.voice = voice;
      words.pitch = pitch.mine();
    }
    const end = (heard: boolean) => { clearTimeout(limit); resolve(heard); };
    // 포기한 말이 뒤늦게 소리 나지 않게 줄에서도 뺀다.
    let limit = setTimeout(() => { speechSynthesis.cancel(); end(false); }, patience);
    words.onstart = () => { started?.(); clearTimeout(limit); limit = setTimeout(end, 60_000, true); };
    words.onend = () => end(true);
    words.onerror = () => end(false);
    speechSynthesis.speak(words);
  });
}
