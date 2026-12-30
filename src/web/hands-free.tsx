import type { Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Message } from "../shared/types";
import { isDone } from "../shared/voice";
import { type Answering, api, ApiError } from "./api";
import { butler } from "./butler";
import { onIphone } from "./device";
import { Markdown } from "./markdown";
import { messageOf } from "./ui";
import { canRecord, openEar, type Ear, fetchReadyMade, hush, GREETING, INTERRUPTED, isReadyMade, myVoice, pitch, prime, saveVoice, soundReady, speak, spoken, voices } from "./voice";

const KEY = "madi-listening";
const SAMPLE = "네, 말씀하십시오. 무엇을 도와드릴까요?";
/** 잠깐 못 듣게 되면 이만큼 쉬고 다시 듣는다. */
const REST_MS = 5_000;
/** 한도는 1분 단위로 풀리기도 해서 조금 더 쉰다. */
const LIMITED_MS = 20_000;
const REOPEN_MS = 2_000;
/** 이어 듣다가 끊겼을 때 다시 여는 데 두는 틈. 이만큼 안에 또 끊기면 REOPEN_MS로 쉰다. */
const RESUME_MS = 200;
const RESUME_AGAIN_MS = 10_000;
/** 부르지 않았는데 나온 뒤로 더 까다롭게 듣는 시간 */
const DOUBT_MS = 60_000;
/** 대답한 뒤 이만큼은 다시 부르지 않아도 이어서 말할 수 있다. */
const FOLLOW_MS = 8_000;
/** 말하는 도중에 듣기를 그만두지 않는다. 넘기지 못한 소리가 나도 이 뒤에는 다시 불러야 한다. */
const SPEAKING_MS = 3_000;

export const handsFree = {
  saved: () => canRecord && localStorage.getItem(KEY) !== "off",
  save(on: boolean) {
    if (on) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, "off");
  },
};

/** 말이 끝난 때부터 글로 바뀔 때(wrote), 답이 올 때(said), 저장된 답이 화면에 올 때(saved)까지의 ms */
interface Timed { from: number; wrote?: number; said?: number; saved?: number }

/** 이보다 긴 대답은 한눈에 들어오게 글자를 줄인다. */
const LONG_ANSWER = 90;

type Phase = "opening" | "standby" | "awake" | "writing" | "thinking" | "speaking" | "blocked" | "resting" | "limited";
const WORDS: Record<Phase, string> = {
  opening: "마이크를 켜는 중", standby: "\"자비스\"라고 부르세요", awake: "네, 말씀하세요", writing: "알아듣는 중",
  thinking: "생각하는 중", speaking: "\"자비스\"라고 하면 멈춥니다", blocked: "화면을 한 번 눌러 주세요",
  resting: "연결이 고르지 않아 잠시 뒤 다시 듣습니다", limited: "음성 무료 한도에 걸려 잠시 뒤 다시 듣습니다",
};

let warmed = 0;
/** 말을 시작하면 서버와의 연결을 미리 열어, 말이 끝난 뒤 다시 잇느라 늦지 않게 한다. 정해진 파일만 받아 서버 일은 시키지 않는다. */
function warmUp() {
  if (Date.now() - warmed < 15_000) return;
  warmed = Date.now();
  void fetch("/manifest.webmanifest", { method: "HEAD", cache: "no-store" }).catch(() => undefined);
}

/** 앱 아이콘과 같은 대나무 마디. 목소리가 클수록 마디가 넓어지고, 생각할 때는 아래에서 위로 자란다. */
const JOINTS = [.5, .8, 1, .7, .45];
const Stalk = ({ phase, at }: { phase: Phase; at: Ref<HTMLSpanElement> }) => (
  <span class={`stalk ${phase}`} ref={at} aria-hidden="true">{JOINTS.map((reach, i) => <i key={i} style={{ "--reach": reach, "--order": JOINTS.length - i }} />)}</span>
);

/** iPhone은 기기 목소리로 읽을 때 마이크를 놓아야 들린다. 그동안은 불러서 끊을 수 없다. */
const mustRelease = () => onIphone && butler.now().t !== "on";

/** 화면이 열려 있는 동안 "자비스"를 기다리고, 들은 일을 시키고, 답을 소리로 읽는다. */
export function HandsFree({ working, last, chat, onSay }: {
  working: boolean; last?: Message; chat(): string | undefined; onSay(text: string, answer: Answering): Promise<boolean>;
}) {
  const [phase, setPhase] = useState<Phase>("opening");
  /** 부르면 말하는 화면을 펼친다. */
  const [talking, setTalking] = useState(false);
  const [asked, setAsked] = useState("");
  const [answer, setAnswer] = useState("");
  const ear = useRef<Ear | null>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  /** 이때까지는 부르지 않아도 듣는다. */
  const awakeUntil = useRef(0);
  const waiting = useRef(false);
  /** 말하는 화면을 닫으면 올라간다. 닫기 전에 시작한 일이 화면을 다시 펼치지 않게 한다. */
  const round = useRef(0);
  const gone = useRef(false);
  /** 소리 내어 말할 때마다 올라간다. 새로 말하기 시작했으면 앞의 말은 끝난 뒤의 일을 하지 않는다. */
  const turn = useRef(0);
  const breakable = useRef(false);
  /** 말이 끝난 때와, 그 말이 글로 바뀌기까지 걸린 시간. 첫소리가 나면 함께 기록하고 비운다. */
  const clock = useRef<Timed | null>(null);
  /** 불렀는지 가리려고 보내는 중인 소리. 듣기를 그만두면 보내다가도 멈춘다. */
  const sending = useRef<AbortController | null>(null);
  /** 지금 읽는 대답을 불러서 끊을 수 있는지 */
  const [canCall, setCanCall] = useState(false);
  const [muted, setMuted] = useState(false);
  /** 소리가 막혀 읽지 못한 대답. 누르면 읽는다. */
  const [unheard, setUnheard] = useState<(() => void) | null>(null);
  const [ready, setReady] = useState(soundReady);
  const now = useRef({ chat, onSay });
  now.current = { chat, onSay };
  /** 마이크나 키처럼 직접 풀어야 하는 문제 */
  const [problem, setProblem] = useState("");
  /** 올리면 마이크를 다시 연다. */
  const [tries, setTries] = useState(0);

  /** 읽는 도중에 그만 읽기나 닫기를 눌렀는지 */
  const quit = useRef(false);
  /** 부른 뒤 이어 듣기가 왜 끝났는지. 다음에 들은 말과 함께 기록에 남긴다. */
  const after = useRef<"tap" | "time" | "ended" | undefined>(undefined);
  /** 이어 듣다가 마이크가 끊겨, 다시 열면 이어 들어야 한다. */
  const resume = useRef(false);
  const resumedAt = useRef(0);
  /** "말씀하십시오."라고 하는 중인지 */
  const greeting = useRef(false);
  const doubtUntil = useRef(0);

  const wait = (awake: boolean) => {
    if (gone.current) return;
    awakeUntil.current = awake ? Date.now() + FOLLOW_MS : 0;
    setPhase(awake ? "awake" : "standby");
    setTalking(awake);
    ear.current?.open(true, awake ? "talk" : "call");
  };
  /** 말하는 동안 들은 것은 부르는지만 본다. 제 목소리를 듣고 답하지 않게 한다. */
  const say = async (text: string, more = true, canBreak = false) => {
    const mine = round.current;
    const my = ++turn.current;
    const listen = (on: boolean) => { breakable.current = on; ear.current?.open(on, "breakIn"); };
    // 집사 목소리는 마이크를 켠 채로 낼 수 있다. iPhone은 기기 목소리만 마이크를 놓아야 들린다.
    let released = false;
    const release = async () => {
      if (!onIphone || released) return;
      released = true;
      breakable.current = false;
      setCanCall(false);
      await ear.current?.release();
    };
    listen(false);
    setCanCall(canBreak);
    setPhase("speaking");
    setUnheard(null);
    if (isReadyMade(text)) await release();
    if (my !== turn.current || mine !== round.current) return;
    const since = Date.now();
    quit.current = false;
    let again = false;
    const timed = clock.current;
    clock.current = null;
    let first: number | undefined;
    const heard = await speak(text, {
      again: () => { again = true; },
      started: () => { if (timed) first ??= Date.now() - timed.from; },
      device: release,
      // 제 이름이 나오는 문장에서는 그 소리에 스스로 멈추게 되므로, 그 문장만 듣지 않는다.
      sentence: (sentence) => { if (canBreak && !released && !mustRelease() && my === turn.current) listen(!/자비스|jarvis/i.test(sentence)); },
    });
    api.sound({ heard, again, wrote: timed?.wrote, said: timed?.said, saved: timed?.saved, first, ms: Date.now() - since, letters: text.length, ready: soundReady(), voices: voices().length, greeting: isReadyMade(text), quit: gone.current ? "left" : quit.current ? "tap" : undefined, butler: butler.now().t, mic: released || !ear.current ? "off" : ear.current.muted() ? "muted" : "live" });
    if (my !== turn.current) return;
    if (!heard) setUnheard(() => () => void say(text, more, canBreak));
    breakable.current = false;
    if (mine === round.current) wait(more);
  };
  /** 대답하는 중에 부르면 하던 말을 멈추고 다시 듣는다. */
  const breakIn = async (audio: Blob) => {
    const my = turn.current;
    const { signal } = (sending.current = new AbortController());
    const called = await api.calls(audio, signal).catch(() => false);
    if (!called || gone.current || !breakable.current || my !== turn.current) return;
    setAsked("");
    setAnswer("");
    setTalking(true);
    await say(INTERRUPTED);
  };
  const leave = () => {
    quit.current = true;
    // 부르자마자 닫았으면 부르지 않았는데 나온 것이다. 한동안 더 까다롭게 듣는다.
    if (greeting.current) doubtUntil.current = Date.now() + DOUBT_MS;
    after.current = "tap";
    round.current++;
    breakable.current = false;
    waiting.current = false;
    setUnheard(null);
    hush();
    wait(false);
  };

  const stop = (why: string) => {
    round.current++;
    breakable.current = false;
    waiting.current = false;
    ear.current?.close();
    ear.current = null;
    setTalking(false);
    setProblem(why);
  };

  useEffect(() => {
    gone.current = false;
    let dead = false;
    setProblem("");
    setPhase("opening");
    let lock: { release(): Promise<void> } | undefined;
    let timer: ReturnType<typeof setInterval>;
    const start = async () => {
      try {
        const opened = await openEar({
          onLevel: (level) => meter.current?.style.setProperty("--level", String(Math.min(1, level * 8))),
          onSpeech: () => { warmUp(); if (awakeUntil.current) awakeUntil.current = Date.now() + SPEAKING_MS; },
          onHeard: (audio) => void (breakable.current ? breakIn(audio) : hear(audio)),
          // 전화가 오거나 이어폰을 뺀 것이다. 스스로 다시 연다.
          onEnd: () => {
            if (dead) return;
            // 이어 듣던 중이면 말하는 화면을 그대로 두고 바로 연다. 거듭 끊기면 쉬었다가 연다.
            resume.current = awakeUntil.current > 0 && Date.now() - resumedAt.current > RESUME_AGAIN_MS;
            after.current = "ended";
            if (resume.current) {
              resumedAt.current = Date.now();
              awakeUntil.current = 0;
              ear.current = null;
            } else stop("마이크가 끊겨 다시 여는 중입니다.");
            setTimeout(() => { if (!dead) setTries((n) => n + 1); }, resume.current ? RESUME_MS : REOPEN_MS);
          },
        });
        if (dead) return opened.close();
        ear.current = opened;
        // 마이크가 켜져 있으면 누르지 않아도 소리를 낼 수 있는 브라우저가 있다.
        butler.prime();
        wait(resume.current);
        resume.current = false;
        lock = await (navigator as { wakeLock?: { request(type: "screen"): Promise<typeof lock> } }).wakeLock?.request("screen").catch(() => undefined);
        if (dead) void lock?.release();
      } catch (e) {
        if (!dead) stop(messageOf(e));
      }
    };
    void start();
    fetchReadyMade();
    butler.wake();
    timer = setInterval(() => {
      const mic = ear.current;
      if (!mic) return;
      if (!mic.running()) setPhase((p) => (p === "standby" || p === "awake" ? "blocked" : p));
      else setPhase((p) => (p === "blocked" ? "standby" : p));
      setReady(soundReady());
      setMuted(mic.muted());
      if (awakeUntil.current && Date.now() > awakeUntil.current) { after.current = "time"; wait(false); }
    }, 500);
    // iPhone은 화면을 한 번 눌러야 소리를 내고 소리 크기를 재게 해 준다. 손가락을 댈 때가 아니라 뗄 때만 누른 것으로 친다.
    const touch = () => { ear.current?.resume(); prime(); };
    const TOUCHES = ["touchend", "click", "keydown"] as const;
    TOUCHES.forEach((type) => addEventListener(type, touch));
    return () => {
      gone.current = dead = true;
      sending.current?.abort();
      clearInterval(timer);
      TOUCHES.forEach((type) => removeEventListener(type, touch));
      ear.current?.close();
      ear.current = null;
      hush();
      void lock?.release();
    };
  }, [tries]);

  /** 답이 저장되어 화면에 오기를 기다리지 않고, 답이 나오자마자 읽는다. */
  const early = (answer: Answering, timed: Timed): Answering => (onEvent) => answer((event) => {
    if (event.t === "saying") {
      timed.said = Date.now() - timed.from;
      if (waiting.current) {
        waiting.current = false;
        setAnswer(event.text);
        void say(spoken(event.text), true, true);
      }
    } else if (event.t === "message") timed.saved = Date.now() - timed.from;
    onEvent(event);
  });

  async function hear(audio: Blob) {
    const awake = awakeUntil.current > 0;
    const mine = round.current;
    const timed: Timed = { from: Date.now() };
    // 글로 바꾸는 동안 시간이 다 돼 화면이 접히지 않게 한다.
    awakeUntil.current = 0;
    ear.current?.open(false);
    if (awake) setPhase("writing");
    const why = after.current;
    after.current = undefined;
    try {
      // 이미 부른 뒤의 말은 시킨 일이므로 화면을 떠나도 끝까지 보낸다.
      const cancel = awake ? null : (sending.current = new AbortController());
      const { text, called, answer } = await api.hear(audio, awake, now.current.chat(), cancel?.signal, { after: why, doubt: !awake && Date.now() < doubtUntil.current });
      // 답을 받기 시작했으면 끊지 않는다.
      if (sending.current === cancel) sending.current = null;
      timed.wrote = Date.now() - timed.from;
      if (gone.current) return;
      // 그사이 말하는 화면을 닫았어도 서버는 이미 일을 시작했다. 대화에는 보여 준다.
      if (mine !== round.current) return void (answer && now.current.onSay(text, answer));
      if (isDone(text)) return leave();
      if (!text && !called) return wait(false);
      setAsked(text);
      setAnswer("");
      setTalking(true);
      clock.current = timed;
      if (!answer) {
        greeting.current = true;
        await say(GREETING);
        greeting.current = false;
        return;
      }
      setPhase("thinking");
      waiting.current = true;
      // iPhone은 마이크를 놓고 스피커로 바꾸는 데 0.45초가 걸린다. 답을 기다리는 동안 미리 해 둔다.
      if (mustRelease()) void ear.current?.release();
      if (!(await now.current.onSay(text, early(answer, timed))) && !gone.current && waiting.current && mine === round.current) {
        waiting.current = false;
        await say("보내지 못했습니다. 다시 말씀해 주세요.");
      }
    } catch (e) {
      if (gone.current || mine !== round.current) return;
      if (e instanceof ApiError && e.status === 409) return void (await say("앞의 일을 아직 하고 있습니다."));
      // 잠깐 끊기거나 1분 한도에 걸린 것이면 계속 듣는다. 키가 없는 것처럼 다시 해도 안 되는 일이면 끈다.
      if (!(e instanceof ApiError) || (e.status >= 400 && e.status < 500 && e.status !== 429)) return stop(messageOf(e));
      const limited = e.status === 429;
      setPhase(limited ? "limited" : "resting");
      setTalking(false);
      setTimeout(() => { if (mine === round.current) wait(false); }, limited ? LIMITED_MS : REST_MS);
    }
  }

  useEffect(() => {
    if (!waiting.current || working || last?.role !== "assistant") return;
    waiting.current = false;
    const text = last.meta.error ?? last.content;
    setAnswer(text);
    // 승인은 말로 받지 않는다. 화면을 접어 카드를 보여 준다.
    if (last.meta.approvals?.length) void say(`${spoken(text)} 화면의 카드를 확인해 주세요.`, false, true);
    else void say(spoken(text), true, true);
  }, [working, last?.id]);

  useEffect(() => {
    if (!talking) return;
    panel.current?.focus();
    // 화면 위아래 끝까지 같은 색이 되게 브라우저가 칠하는 곳도 바꾼다.
    const metas = [...document.querySelectorAll<HTMLMetaElement>("meta[name=theme-color]")];
    const before = metas.map((m) => m.content);
    metas.forEach((m) => { m.content = getComputedStyle(panel.current!).backgroundColor; });
    return () => metas.forEach((m, i) => { m.content = before[i]!; });
  }, [talking]);

  if (talking) {
    return (
      <div class="talk" ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label="말로 시키기" onKeyDown={(e) => { if (e.key === "Escape") leave(); }}>
        <div class={answer.length > LONG_ANSWER ? "said long" : "said"}>
          {asked && <p class="asked">{asked}</p>}
          {answer && <Markdown text={answer} />}
        </div>
        <Stalk phase={phase} at={meter} />
        <p role="status">{phase === "speaking" && (!canCall || muted) ? "대답하는 중" : WORDS[phase]}</p>
        <div class="row">
          {unheard && phase !== "speaking" && <button class="plain" onClick={() => { prime(); unheard(); }}>소리로 듣기</button>}
          {phase === "speaking" && <button class="plain" onClick={() => { quit.current = true; hush(); }}>그만 읽기</button>}
          <button class="plain" onClick={leave}>닫기</button>
        </div>
      </div>
    );
  }
  return (
    <div class="hands-free" role="status">
      <Stalk phase={problem ? "blocked" : phase} at={meter} />
      <p>{problem || (phase === "standby" && !ready ? "화면을 한 번 누르고 \"자비스\"라고 부르세요" : WORDS[phase])}</p>
      {unheard && !problem && <button class="plain" onClick={() => { prime(); setTalking(true); unheard(); }}>소리로 듣기</button>}
      {problem && <button class="plain" onClick={() => setTries((n) => n + 1)}>다시 듣기</button>}
    </div>
  );
}

export function HandsFreeSetting() {
  const [on, setOn] = useState(handsFree.saved());
  const [list, setList] = useState(voices);
  const [mine, setMine] = useState(myVoice()?.voiceURI ?? "");
  const [height, setHeight] = useState(pitch.mine());
  // 목소리 목록은 조금 늦게 오는 브라우저가 있다.
  useEffect(() => {
    const load = () => { setList(voices()); setMine(myVoice()?.voiceURI ?? ""); setHeight(pitch.mine()); };
    window.speechSynthesis?.addEventListener?.("voiceschanged", load);
    return () => window.speechSynthesis?.removeEventListener?.("voiceschanged", load);
  }, []);
  return (
    <section class="provider">
      <div class="head">
        <h3>"자비스"로 부르기</h3>
        <span class={on ? "on" : ""}>{on ? "켜짐" : "꺼짐"}</span>
        {canRecord && <button class="plain" onClick={() => { handsFree.save(!on); setOn(!on); }}>{on ? "끄기" : "켜기"}</button>}
      </div>
      <p class="hint">대화 화면이 열려 있는 동안 늘 듣고, 부르면 말하는 화면으로 바뀌어 소리로 대답합니다. 부르지 않은 말소리도 "자비스"인지 가리려고 밖으로 보냅니다.</p>
      <details class="more-info">
        <summary>말소리가 가는 곳</summary>
        <p>부르는지 듣는 소리는 Cloudflare로 보냅니다. 부른 뒤의 말은 Groq으로 보내고, Groq 키가 없으면 OpenAI로 보냅니다. 한쪽이 안 되거나 늦으면 다른 쪽으로도 보냅니다. 마디에는 녹음을 남기지 않습니다.</p>
      </details>
      {list.length > 0 && (
        <div class="head">
          <label>목소리 <select value={mine} onChange={(e) => { saveVoice(e.currentTarget.value); setMine(e.currentTarget.value); setHeight(pitch.mine()); void speak(SAMPLE); }}>
            {list.map((v) => <option key={v.voiceURI} value={v.voiceURI}>{v.name}</option>)}
          </select></label>
          <button class="plain" onClick={() => void speak(SAMPLE)}>들어 보기</button>
        </div>
      )}
      {list.length > 0 && (
        <label class="height">낮게
          <input type="range" min="0.4" max="1.4" step="0.05" value={height} aria-label="목소리 높이"
            onChange={(e) => { pitch.save(e.currentTarget.valueAsNumber); setHeight(pitch.mine()); void speak(SAMPLE); }} />
          높게</label>
      )}
      <ButlerSetting />
    </section>
  );
}

function ButlerSetting() {
  const [state, setState] = useState(butler.now);
  useEffect(() => butler.watch(setState), []);
  if (onIphone) {
    return (
      <>
        <div class="head"><h3>집사 목소리</h3><span>쓸 수 없음</span></div>
        <p class="hint">이 기기에서는 메모리가 모자라 화면이 꺼지므로 막아 두었습니다. 대답은 위에서 고른 목소리로 읽습니다.</p>
      </>
    );
  }
  return (
    <>
      <div class="head">
        <h3>집사 목소리</h3>
        <span class={state.t === "on" ? "on" : ""} role="status">
          {state.t === "on" ? "켜짐" : state.t === "getting" ? `받는 중 ${Math.round(state.bytes / 1e6)} / 약 400MB` : state.t === "starting" ? "켜는 중" : "꺼짐"}
        </span>
        {state.t === "on" && <button class="plain" onClick={() => { butler.prime(); void speak(SAMPLE); }}>들어 보기</button>}
        <button class="plain" onClick={() => (state.t === "off" ? butler.turnOn() : void butler.turnOff())}>{state.t === "off" ? "받아서 켜기" : "끄고 지우기"}</button>
      </div>
      <p class="hint">
        {state.t === "off" && state.why ? state.why : state.t === "on" ? `한마디를 만드는 데 ${(state.ms / 1000).toFixed(1)}초 걸립니다(${state.gpu ? "그래픽 칩" : "CPU"} 사용). 늦어지면 위에서 고른 목소리로 대답합니다.`
          : "약 400MB를 이 기기에 한 번 받습니다. 와이파이에서 켜고, 다 받을 때까지 이 화면을 열어 두세요. 대답은 밖으로 보내지 않고 이 기기에서 소리로 만듭니다."}
        {" "}<a href="https://huggingface.co/Supertone/supertonic-3" target="_blank" rel="noreferrer">Supertonic 3</a> (Supertone, <a href="https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE" target="_blank" rel="noreferrer">OpenRAIL-M</a>)
      </p>
    </>
  );
}
