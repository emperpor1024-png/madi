import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Approval, ChatEvent, Message } from "../shared/types";
import { api } from "./api";
import { ApprovalCard } from "./approval";
import { HandsFree, handsFree } from "./hands-free";
import { Markdown } from "./markdown";
import { Icon, messageOf } from "./ui";
import { canRecord, record, type Recording } from "./voice";

const POLL_MS = 3_000;

const EXAMPLES = [
  "이번 주말 서울 날씨 찾아서 정리해 줘",
  "치과 예약은 1월 9일 3시라고 적어 둬",
  "나는 답을 세 줄 이내로 받는 게 좋아. 기억해 줘",
];

export function ChatView({ chatId, listen = false }: { chatId?: string; listen?: boolean }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [working, setWorking] = useState<string | null>(null);
  /** 이 화면과 연결이 끊겼지만 서버가 아직 처리하고 있는지 */
  const [away, setAway] = useState(false);
  const [error, setError] = useState("");
  // 주소로 켠 것은 이 화면을 떠나면 꺼진다. 남이 만든 링크가 늘 듣게 만들지는 못한다.
  const [hands, setHands] = useState(handsFree.saved() || (listen && canRecord));
  const [visible, setVisible] = useState(document.visibilityState === "visible");
  // 새 대화가 만들어지면 주소가 바뀐다. 그때 이미 화면에 있는 내용을 다시 불러오지 않는다.
  const shown = useRef<string | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);
  /** 보냈는지 불확실한 말. 같은 말을 다시 보내면 같은 번호를 써서 두 번 처리되지 않게 한다. */
  const unsure = useRef<{ text: string; requestId: string } | null>(null);

  async function load(id: string) {
    try {
      const data = await api.chat(id);
      if (shown.current !== id) return;
      setMessages(data.messages);
      setApprovals(data.approvals);
      setAway(data.working);
      setError("");
    } catch (e) {
      setError(messageOf(e));
    }
  }

  useEffect(() => {
    if (shown.current === chatId) return;
    shown.current = chatId;
    setMessages([]);
    setApprovals([]);
    setError("");
    setWorking(null);
    if (chatId) void load(chatId);
  }, [chatId]);

  // 앱을 나간 사이 연결이 끊겨도 서버는 잠시 더 일한다. 답이 올 때까지 확인하고, 서버가 멈췄으면 다시 시도하게 한다.
  const last = messages.at(-1);
  const unanswered = last?.role === "user" && !working;
  const stalled = unanswered && !away;
  useEffect(() => {
    if (!unanswered || stalled || !chatId) return;
    const timer = setInterval(() => void load(chatId), POLL_MS);
    return () => clearInterval(timer);
  }, [unanswered, stalled, chatId]);

  // 앱을 나갔다 돌아오면 그사이 끝난 답을 가져온다.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && shown.current && !working) void load(shown.current);
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [working]);

  // 화면이 가려지면 마이크를 놓는다.
  useEffect(() => {
    const change = () => {
      const seen = document.visibilityState === "visible";
      setVisible(seen);
      // 전화가 와서 마이크가 끊겼어도 돌아오면 다시 듣는다.
      if (seen && handsFree.saved()) setHands(true);
    };
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => { if (listen && canRecord) setHands(true); }, [listen]);

  useLayoutEffect(() => end.current?.scrollIntoView({ block: "end" }), [messages, approvals, working]);

  /** 보내지 못했으면 false. 입력한 글은 입력창에 그대로 둔다. */
  async function send(text?: string): Promise<boolean> {
    setError("");
    setWorking("생각하는 중");
    if (text) {
      setMessages((list) => [...list, {
        id: -Date.now(), role: "user", content: text, meta: {}, created_at: new Date().toISOString(),
      }]);
    } else {
      setMessages((list) => list.filter((m, i) => !(m.meta.error && i === list.length - 1)));
    }
    let current = shown.current;
    if (text && unsure.current?.text !== text) unsure.current = { text, requestId: crypto.randomUUID() };
    const requestId = text ? unsure.current!.requestId : undefined;
    let accepted = false;
    let finished = false;
    const onEvent = (event: ChatEvent) => {
      if (event.t === "chat") {
        accepted = true;
        unsure.current = null;
        // 답을 기다리는 동안 다른 대화로 옮겼다면 화면을 건드리지 않는다.
        if (shown.current !== current) return;
        current = shown.current = event.id;
        if (event.id !== chatId) location.replace(`#/c/${event.id}`);
        return;
      }
      if (event.t === "message") finished = true;
      if (shown.current !== current) return;
      if (event.t === "tool") setWorking(`${event.label} 하는 중`);
      else if (event.t === "approval") setApprovals((list) => [...list, event.approval]);
      else setMessages((list) => [...list, event.message]);
    };
    try {
      await api.send({ chatId: current, text, requestId }, onEvent);
    } catch (e) {
      if (!accepted && shown.current === current) {
        setError(messageOf(e));
        if (text) setMessages((list) => list.slice(0, -1));
      }
    }
    if (shown.current === current) {
      if (accepted && !finished && current) await load(current);
      setWorking(null);
    }
    return accepted;
  }

  function settle(approval: Approval, message: Message) {
    setApprovals((list) => list.map((a) => (a.id === approval.id ? approval : a)));
    setMessages((list) => [...list, message]);
  }

  // 메일 속 지시가 사적인 내용을 주소에 실은 링크를 만들게 할 수 있다. 그런 대화에서는 도구가 준 주소만 누를 수 있게 한다.
  const links = messages.some((m) => m.meta.personal)
    ? new Set(messages.flatMap((m) => m.meta.tools ?? []).flatMap((t) => t.sources ?? []).map((s) => s.url))
    : undefined;

  // 답이 아직 없거나 끊긴 승인 요청도 사라지지 않게 끝에 보여 준다.
  const placed = new Set(messages.flatMap((m) => m.meta.approvals ?? []));
  const floating = approvals.filter((a) => !placed.has(a.id));
  const card = (a: Approval) => <ApprovalCard key={a.id} approval={a} onSettled={settle} />;

  return (
    <>
      <header class="bar">
        <a class="icon" href="#/list" aria-label="지난 대화와 설정"><Icon d="M4 7h16M4 12h16M4 17h10" /></a>
        <a class="icon" href="#/" aria-label="새 대화"><Icon d="M12 5v14M5 12h14" /></a>
      </header>
      <main class="chat">
        {!messages.length && !chatId && !working && (
          <div class="blank">
            <h1>무엇을 할까요?</h1>
            <ul>{EXAMPLES.map((text) => <li key={text}><button onClick={() => send(text)}>{text}</button></li>)}</ul>
          </div>
        )}
        <div class="stem" aria-live="polite">
          {messages.map((m) => m.role === "user" ? (
            <p class="ask" key={m.id}>{m.content}</p>
          ) : (
            <article class="reply" key={m.id}>
              {m.meta.error ? (
                <div class="failed">
                  <p class="error">{m.meta.error}</p>
                  {m === last && !working && <button onClick={() => send()}>다시 시도</button>}
                </div>
              ) : <Markdown text={m.content} links={links} />}
              {approvals.filter((a) => m.meta.approvals?.includes(a.id)).map(card)}
              <Trace message={m} />
            </article>
          ))}
          {floating.map(card)}
          {(working || (unanswered && !stalled)) && <p class="working">{working ?? "처리하는 중"}</p>}
          {stalled && (
            <div class="failed">
              <p class="error">처리하다가 끊겼습니다.</p>
              <button onClick={() => send()}>다시 시도</button>
            </div>
          )}
        </div>
        {error && <p class="error" role="alert">{error}</p>}
        <div ref={end} class="end" />
      </main>
      {hands && visible && (
        <HandsFree working={!!working} last={last} onSay={send} onOff={(problem) => {
          setHands(false);
          if (problem) setError(problem);
          else handsFree.save(false);
        }} />
      )}
      <Composer busy={!!working} mic={!hands} onSend={send} />
    </>
  );
}

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).hostname : "");

function Trace({ message }: { message: Message }) {
  const tools = message.meta.tools ?? [];
  const sources = [...new Map(tools.flatMap((t) => t.sources ?? []).filter((s) => /^https?:/i.test(s.url)).map((s) => [s.url, s])).values()];
  const { answeredBy } = message.meta;
  if (!tools.length && !answeredBy) return null;
  if (!tools.length) return <p class="trace">{answeredBy}가 대신 답했습니다</p>;
  return (
    <details class="trace">
      <summary>{[...new Set(tools.map((t) => (t.ok ? t.label : `${t.label} 실패`)))].join(", ")}{answeredBy && `, ${answeredBy}가 대신 답함`}</summary>
      {sources.length > 0 && (
        <ul>{sources.map((s) => (
          <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a><span>{hostOf(s.url)}</span></li>
        ))}</ul>
      )}
    </details>
  );
}

function Composer({ busy, mic, onSend }: { busy: boolean; mic: boolean; onSend(text: string): Promise<boolean> }) {
  const [text, setText] = useState("");
  const [voice, setVoice] = useState<"off" | "listening" | "writing">("off");
  const [problem, setProblem] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const recording = useRef<Recording | null>(null);
  const gone = useRef(false);

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text, voice]);

  // 화면을 떠나면 듣지 않는다.
  useEffect(() => () => { gone.current = true; recording.current?.cancel(); }, []);

  async function deliver(sent: string) {
    setText("");
    if (!(await onSend(sent))) setText((now) => now || sent);
  }

  async function submit() {
    const sent = text.trim();
    if (sent && !busy) await deliver(sent);
  }

  async function hear() {
    if (recording.current || busy) return;
    setProblem("");
    setVoice("listening");
    try {
      const now = recording.current = await record((level) => { meter.current?.style.setProperty("--level", String(Math.min(1, level * 8))); });
      if (gone.current) return now.cancel();
      const audio = await now.done;
      if (!audio) return;
      setVoice("writing");
      const heard = (await api.voice(audio)).text;
      if (!gone.current) void deliver(heard);
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      recording.current = null;
      setVoice("off");
    }
  }

  if (voice !== "off") {
    return (
      <div class="composer hearing" role="status">
        <span class="meter" ref={meter} aria-hidden="true" />
        <p>{voice === "listening" ? "듣고 있습니다" : "글로 바꾸는 중"}</p>
        {voice === "listening" && (
          <>
            <button class="plain" onClick={() => recording.current?.cancel()}>취소</button>
            <button class="primary" onClick={() => recording.current?.finish()}>다 말했음</button>
          </>
        )}
      </div>
    );
  }
  return (
    <form class="composer" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {problem && <p class="error" role="alert">{problem}</p>}
      <textarea
        ref={field} rows={1} maxLength={8000} value={text} placeholder="시킬 일을 적어 주세요" aria-label="시킬 일"
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          // 한글 조합 중의 Enter는 글자를 끝내는 키다. 휴대폰에서는 줄바꿈으로 둔다.
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {mic && canRecord && !text.trim()
        ? <button type="button" class="send" disabled={busy} aria-label="말로 시키기" onClick={() => void hear()}><Icon d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" /></button>
        : <button class="send" disabled={busy || !text.trim()} aria-label="보내기"><Icon d="M12 19V5M6 11l6-6 6 6" /></button>}
    </form>
  );
}
