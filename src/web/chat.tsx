import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Approval, ChatEvent, Message } from "../shared/types";
import { api } from "./api";
import { ApprovalCard } from "./approval";
import { Markdown } from "./markdown";
import { Icon, messageOf } from "./ui";

const EXAMPLES = [
  "이번 주말 서울 날씨 찾아서 정리해 줘",
  "치과 예약은 1월 9일 3시라고 적어 둬",
  "나는 답을 세 줄 이내로 받는 게 좋아. 기억해 줘",
];

export function ChatView({ chatId }: { chatId?: string }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState("");
  // 새 대화가 만들어지면 주소가 바뀐다. 그때 이미 화면에 있는 내용을 다시 불러오지 않는다.
  const shown = useRef<string | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);

  async function load(id: string) {
    try {
      const data = await api.chat(id);
      if (shown.current !== id) return;
      setMessages(data.messages);
      setApprovals(data.approvals);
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

  // 앱을 나갔다 돌아오면 그사이 끝난 답을 가져온다.
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && shown.current && !working) void load(shown.current);
    };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [working]);

  useLayoutEffect(() => end.current?.scrollIntoView({ block: "end" }), [messages, approvals, working]);

  async function send(text?: string) {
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
    let finished = false;
    const onEvent = (event: ChatEvent) => {
      if (event.t === "chat") {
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
      await api.send({ chatId: current, text }, onEvent);
      if (!finished && shown.current === current && current) await load(current);
    } catch (e) {
      if (shown.current === current) setError(messageOf(e));
    }
    if (shown.current === current) setWorking(null);
  }

  function settle(approval: Approval, message: Message) {
    setApprovals((list) => list.map((a) => (a.id === approval.id ? approval : a)));
    setMessages((list) => [...list, message]);
  }

  const last = messages.at(-1);
  // 답이 저장되기 전에 온 승인 요청은 진행 표시 옆에 둔다.
  const placed = new Set(messages.flatMap((m) => m.meta.approvals ?? []));
  const floating = working ? approvals.filter((a) => !placed.has(a.id) && a.status === "pending") : [];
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
              ) : <Markdown text={m.content} />}
              {approvals.filter((a) => m.meta.approvals?.includes(a.id)).map(card)}
              <Trace message={m} />
            </article>
          ))}
          {floating.map(card)}
          {working && <p class="working">{working}</p>}
        </div>
        {error && <p class="error" role="alert">{error}</p>}
        <div ref={end} class="end" />
      </main>
      <Composer busy={!!working} onSend={send} />
    </>
  );
}

function Trace({ message }: { message: Message }) {
  const tools = message.meta.tools ?? [];
  const sources = [...new Map(tools.flatMap((t) => t.sources ?? []).map((s) => [s.url, s])).values()];
  if (!tools.length) return null;
  return (
    <details class="trace">
      <summary>{[...new Set(tools.map((t) => (t.ok ? t.label : `${t.label} 실패`)))].join(", ")}</summary>
      {sources.length > 0 && (
        <ul>{sources.map((s) => (
          <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a><span>{new URL(s.url).hostname}</span></li>
        ))}</ul>
      )}
    </details>
  );
}

function Composer({ busy, onSend }: { busy: boolean; onSend(text: string): void }) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = field.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  function submit() {
    if (!text.trim() || busy) return;
    onSend(text.trim());
    setText("");
  }

  return (
    <form class="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <textarea
        ref={field} rows={1} value={text} placeholder="시킬 일을 적어 주세요" aria-label="시킬 일"
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          // 한글 조합 중의 Enter는 글자를 끝내는 키다. 휴대폰에서는 줄바꿈으로 둔다.
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <button class="send" disabled={busy || !text.trim()} aria-label="보내기"><Icon d="M12 19V5M6 11l6-6 6 6" /></button>
    </form>
  );
}
