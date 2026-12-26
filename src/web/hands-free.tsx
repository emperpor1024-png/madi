import { useEffect, useRef, useState } from "preact/hooks";
import type { Message } from "../shared/types";
import { api } from "./api";
import { messageOf } from "./ui";
import { canRecord, openEar, type Ear, prime, speak, spoken } from "./voice";

const KEY = "madi-hands-free";
/** 대답한 뒤 이만큼은 다시 부르지 않아도 이어서 말할 수 있다. */
const FOLLOW_MS = 8_000;
/** 말하는 도중에 듣기를 그만두지 않는다. 넘기지 못한 소리가 나도 이 뒤에는 다시 불러야 한다. */
const SPEAKING_MS = 3_000;

export const handsFree = {
  saved: () => canRecord && localStorage.getItem(KEY) === "1",
  save(on: boolean) {
    if (on) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  },
};

type Phase = "opening" | "standby" | "awake" | "writing" | "thinking" | "speaking" | "blocked";
const WORDS: Record<Phase, string> = {
  opening: "마이크를 켜는 중", standby: "\"자비스\"라고 불러 주세요", awake: "네, 말씀하세요", writing: "알아듣는 중",
  thinking: "생각하는 중", speaking: "대답하는 중", blocked: "화면을 한 번 눌러 주세요",
};

/** 화면이 열려 있는 동안 "자비스"를 기다리고, 들은 일을 시키고, 답을 소리로 읽는다. */
export function HandsFree({ working, last, onSay, onOff }: {
  working: boolean; last?: Message; onSay(text: string): Promise<boolean>; onOff(problem?: string): void;
}) {
  const [phase, setPhase] = useState<Phase>("opening");
  const ear = useRef<Ear | null>(null);
  const meter = useRef<HTMLSpanElement>(null);
  /** 이때까지는 부르지 않아도 듣는다. */
  const awakeUntil = useRef(0);
  const asked = useRef(false);
  const gone = useRef(false);
  const now = useRef({ onSay, onOff });
  now.current = { onSay, onOff };

  const wait = (awake: boolean) => {
    if (gone.current) return;
    awakeUntil.current = awake ? Date.now() + FOLLOW_MS : 0;
    setPhase(awake ? "awake" : "standby");
    ear.current?.open(true);
  };
  /** 말하는 동안은 듣지 않는다. 제 목소리를 듣고 답하게 된다. */
  const say = async (text: string) => {
    ear.current?.open(false);
    setPhase("speaking");
    await speak(text);
    wait(true);
  };

  useEffect(() => {
    let lock: { release(): Promise<void> } | undefined;
    let timer: ReturnType<typeof setInterval>;
    const start = async () => {
      try {
        const opened = await openEar({
          onLevel: (level) => meter.current?.style.setProperty("--level", String(Math.min(1, level * 8))),
          onSpeech: () => { if (awakeUntil.current) awakeUntil.current = Date.now() + SPEAKING_MS; },
          onHeard: (audio) => void hear(audio),
          onEnd: () => { if (!gone.current) now.current.onOff("마이크가 끊겼습니다. 다시 켜 주세요."); },
        });
        if (gone.current) return opened.close();
        ear.current = opened;
        wait(false);
        lock = await (navigator as { wakeLock?: { request(type: "screen"): Promise<typeof lock> } }).wakeLock?.request("screen").catch(() => undefined);
        if (gone.current) void lock?.release();
      } catch (e) {
        if (!gone.current) now.current.onOff(messageOf(e));
      }
    };
    void start();
    timer = setInterval(() => {
      const mic = ear.current;
      if (!mic) return;
      if (!mic.running()) setPhase((p) => (p === "standby" || p === "awake" ? "blocked" : p));
      else setPhase((p) => (p === "blocked" ? "standby" : p));
      if (awakeUntil.current && Date.now() > awakeUntil.current) wait(false);
    }, 500);
    // iPhone은 화면을 한 번 눌러야 소리를 내고 소리 크기를 재게 해 준다.
    const touch = () => { ear.current?.resume(); prime(); };
    addEventListener("pointerdown", touch);
    return () => {
      gone.current = true;
      clearInterval(timer);
      removeEventListener("pointerdown", touch);
      ear.current?.close();
      speechSynthesis?.cancel();
      void lock?.release();
    };
  }, []);

  async function hear(audio: Blob) {
    const awake = awakeUntil.current > 0;
    ear.current?.open(false);
    if (awake) setPhase("writing");
    try {
      const { text, called } = await api.hear(audio, awake);
      if (gone.current) return;
      if (text) {
        setPhase("thinking");
        awakeUntil.current = 0;
        asked.current = true;
        if (!(await now.current.onSay(text)) && !gone.current) {
          asked.current = false;
          await say("보내지 못했습니다. 다시 말씀해 주세요.");
        }
      } else if (called) await say("네");
      else wait(false);
    } catch (e) {
      if (!gone.current) now.current.onOff(messageOf(e));
    }
  }

  useEffect(() => {
    if (!asked.current || working || last?.role !== "assistant") return;
    asked.current = false;
    void say(spoken(last.meta.error ?? last.content));
  }, [working, last?.id]);

  return (
    <div class="hands-free" role="status">
      <span class="meter" ref={meter} aria-hidden="true" />
      <p>{WORDS[phase]}</p>
      {phase === "speaking" && <button class="plain" onClick={() => speechSynthesis.cancel()}>그만 읽기</button>}
      <button class="plain" onClick={() => onOff()}>끄기</button>
    </div>
  );
}

export function HandsFreeSetting() {
  const [on, setOn] = useState(handsFree.saved());
  return (
    <section class="provider">
      <div class="head">
        <h3>"자비스"로 부르기</h3>
        <span class={on ? "on" : ""}>{on ? "켜짐" : "꺼짐"}</span>
        {canRecord && <button class="plain" onClick={() => { handsFree.save(!on); setOn(!on); }}>{on ? "끄기" : "켜기"}</button>}
      </div>
      <p class="hint">켜면 대화 화면이 열려 있는 동안 듣고, 부르면 소리로 대답합니다. 부르지 않은 말소리도 "자비스"인지 가리려고 Groq이나 OpenAI로 보내지만 마디에는 남기지 않습니다.</p>
    </section>
  );
}
