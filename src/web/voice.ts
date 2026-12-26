const MAX_MS = 60_000;
/** 말을 시작하지 않으면 이만큼 기다리고 그만둔다. */
const NO_SPEECH_MS = 8_000;
/** 말이 이만큼 끊기면 다 말한 것으로 본다. */
const PAUSE_MS = 1_500;

export const canRecord = !!navigator.mediaDevices?.getUserMedia && "MediaRecorder" in window;

export interface Recording {
  /** 지금까지 말한 것으로 끝낸다. */
  finish(): void;
  /** 버린다. */
  cancel(): void;
  /** 녹음한 소리. 버렸으면 null */
  done: Promise<Blob | null>;
}

const microphone = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch((error: Error) => {
  throw new Error(error.name === "NotAllowedError" ? "마이크가 막혀 있습니다. 브라우저의 사이트 설정에서 마이크를 허용해 주세요." : "마이크를 쓸 수 없습니다.");
});

const recordType = () => ["audio/mp4", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t));

function meterOf(stream: MediaStream) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  void context.resume();
  const samples = new Float32Array(analyser.fftSize);
  return {
    context,
    level() {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
    },
  };
}

/** 말이 끝날 때까지 듣는다. 조용한 정도는 그 자리의 소리에 맞춘다. */
export async function record(onLevel: (level: number) => void): Promise<Recording> {
  const stream = await microphone();
  const type = recordType();
  const recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
  const parts: Blob[] = [];
  const { context, level: measure } = meterOf(stream);

  const started = Date.now();
  let quiet = Infinity;
  let spoke = 0;
  let keep = true;
  let problem: Error | null = null;
  const stop = () => { if (recorder.state !== "inactive") recorder.stop(); };

  const timer = setInterval(() => {
    const now = Date.now();
    if (now - started > MAX_MS) return stop();
    // 소리 크기를 잴 수 없는 브라우저에서는 사용자가 직접 끝낸다.
    if (context.state !== "running") return;
    const level = measure();
    onLevel(level);
    quiet = Math.min(quiet, level);
    if (level > Math.max(0.01, quiet * 3)) spoke = now;
    if (spoke && now - spoke > PAUSE_MS) stop();
    if (!spoke && now - started > NO_SPEECH_MS) {
      problem = new Error("말소리가 들리지 않았습니다. 다시 눌러 말해 주세요.");
      stop();
    }
  }, 100);

  const done = new Promise<Blob | null>((resolve, reject) => {
    recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    recorder.onstop = () => {
      clearInterval(timer);
      stream.getTracks().forEach((t) => t.stop());
      void context.close();
      if (problem) reject(problem);
      else resolve(keep && parts.length ? new Blob(parts, { type: recorder.mimeType.split(";")[0]! }) : null);
    };
  });
  // 전화가 오거나 앱이 가려져 마이크가 끊기면 거기까지로 끝낸다.
  stream.getTracks().forEach((t) => { t.onended = stop; });
  recorder.start();
  return { finish: stop, cancel: () => { keep = false; problem = null; stop(); }, done };
}

/** 말소리 앞부분이 잘리지 않게 늘 녹음하고, 조용하면 이만큼마다 버리고 새로 시작한다. */
const FRESH_MS = 2_500;
const SHORT_PAUSE_MS = 900;
/** 시키는 말은 생각하며 잠깐 멈추기도 하니 조금 더 기다린다. */
const TALK_PAUSE_MS = 1_400;
const MIN_SPEECH_MS = 250;
const MAX_SPEECH_MS = 20_000;
/** 텔레비전처럼 계속 말소리가 나도 무료 한도(1분 20번)를 넘지 않게 한다. */
const MAX_PER_MINUTE = 15;

export interface Ear {
  /** patient면 말이 끝났다고 보기까지 조금 더 기다린다. */
  open(on: boolean, patient?: boolean): void;
  close(): void;
  running(): boolean;
  resume(): void;
}

/** 마이크를 열어 두고 말소리가 날 때마다 그 한 토막을 넘긴다. */
export async function openEar(on: { onLevel(level: number): void; onSpeech(): void; onHeard(audio: Blob): void; onEnd(): void }): Promise<Ear> {
  const stream = await microphone();
  const type = recordType();
  const { context, level: measure } = meterOf(stream);
  let open = false;
  let closed = false;
  let pause = SHORT_PAUSE_MS;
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
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
    recorder.start();
    since = Date.now();
    first = last = 0;
  };

  const timer = setInterval(() => {
    if (!open || context.state !== "running") return;
    const now = Date.now();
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
    if (first && now - last > pause) {
      sent = sent.filter((t) => t > now - 60_000);
      const use = last - first >= MIN_SPEECH_MS && sent.length < MAX_PER_MINUTE;
      if (use) sent.push(now);
      cut(use);
      begin();
    } else if (first ? now - first > MAX_SPEECH_MS : now - since > FRESH_MS) {
      // 쉬지 않고 이어지는 소리는 마디에게 하는 말이 아니다.
      cut(false);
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
  stream.getTracks().forEach((t) => { t.onended = () => { close(); on.onEnd(); }; });
  return {
    open(value, patient = false) {
      pause = patient ? TALK_PAUSE_MS : SHORT_PAUSE_MS;
      if (open === value || closed) return;
      open = value;
      stream.getTracks().forEach((t) => { t.enabled = value; });
      if (value) begin();
      else cut(false);
    },
    close,
    running: () => context.state === "running",
    resume: () => void context.resume(),
  };
}

let primed = false;
/** iPhone은 누른 순간에 한 번 소리를 내 봐야 그 뒤로 혼자 말할 수 있다. */
export function prime() {
  if (primed || !("speechSynthesis" in window)) return;
  primed = true;
  const hush = new SpeechSynthesisUtterance(" ");
  hush.volume = 0;
  speechSynthesis.speak(hush);
}

const LONGEST = 500;

/** 화면의 글을 소리로 읽을 말로 바꾼다. */
export function spoken(text: string): string {
  const plain = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "").replace(/[*_#`>]/g, "").replace(/\|/g, " ").replace(/^\s*-\s+/gm, "").replace(/[^\S\n]+/g, " ").trim();
  if (plain.length <= LONGEST) return plain;
  const cut = plain.slice(0, LONGEST);
  return `${cut.slice(0, Math.max(cut.lastIndexOf("다."), cut.lastIndexOf("\n"), LONGEST / 2) + 2).trim()} 나머지는 화면에 있습니다.`;
}

/** 다 읽을 때까지 기다린다. 소리가 막힌 브라우저에서는 곧바로 끝난다. */
export function speak(text: string): Promise<void> {
  if (!text || !("speechSynthesis" in window)) return Promise.resolve();
  return new Promise((resolve) => {
    const words = new SpeechSynthesisUtterance(text);
    words.lang = "ko-KR";
    const voice = speechSynthesis.getVoices().find((v) => v.lang.replace("_", "-") === "ko-KR");
    if (voice) words.voice = voice;
    let blocked = setTimeout(end, 3_000);
    function end() { clearTimeout(blocked); resolve(); }
    words.onstart = () => { clearTimeout(blocked); blocked = setTimeout(end, 90_000); };
    words.onend = words.onerror = end;
    speechSynthesis.cancel();
    speechSynthesis.speak(words);
  });
}
