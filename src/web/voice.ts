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

/** 말이 끝날 때까지 듣는다. 조용한 정도는 그 자리의 소리에 맞춘다. */
export async function record(onLevel: (level: number) => void): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch((error: Error) => {
    throw new Error(error.name === "NotAllowedError" ? "마이크가 막혀 있습니다. 브라우저의 사이트 설정에서 마이크를 허용해 주세요." : "마이크를 쓸 수 없습니다.");
  });
  const type = ["audio/mp4", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
  const parts: Blob[] = [];
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  void context.resume();

  const started = Date.now();
  const samples = new Float32Array(analyser.fftSize);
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
    analyser.getFloatTimeDomainData(samples);
    const level = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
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
