import { useState } from "preact/hooks";
import type { Approval, Chat, Memory, Note } from "../shared/types";
import { api } from "./api";
import { messageOf, Page, useLoad, when } from "./ui";

export function ListPage() {
  const { data, error } = useLoad<Chat[]>(api.chats);
  const { data: pending } = useLoad<Approval[]>(api.pending);
  return (
    <Page title="마디" back="#/">
      {!!pending?.length && (
        <nav class="rows waiting" aria-label="승인을 기다리는 일">
          {pending.map((a) => <a key={a.id} href={`#/c/${a.chat_id}`}><span>{a.preview.title}</span><b>확인하기</b></a>)}
        </nav>
      )}
      <nav class="rows">
        <a href="#/todos">할 일</a>
        <a href="#/notes">메모</a>
        <a href="#/memories">기억</a>
        <a href="#/jobs">자동 작업</a>
        <a href="#/runs">실행 기록</a>
        <a href="#/settings">설정</a>
      </nav>
      <h2>지난 대화</h2>
      {error && <p class="error" role="alert">{error}</p>}
      {data?.length === 0 && <p class="hint">아직 대화가 없습니다.</p>}
      <nav class="rows">
        {data?.map((chat) => (
          <a key={chat.id} href={`#/c/${chat.id}`}><span>{chat.title}</span><time>{when(chat.updated_at)}</time></a>
        ))}
      </nav>
    </Page>
  );
}

export function NotesPage() {
  const { data, error } = useLoad<Note[]>(api.notes);
  return (
    <Page title="메모" back="#/list">
      {error && <p class="error" role="alert">{error}</p>}
      {data?.length === 0 && <p class="hint">대화에서 "적어 둬"라고 말하면 여기에 모입니다.</p>}
      {data?.map((note) => (
        <article class="note" key={note.id}>
          <p>{note.content}</p>
          <footer><time>{when(note.created_at)}</time>{note.outside && <span class="outside">외부 내용</span>}{note.tags.map((t) => <span key={t}>{t}</span>)}</footer>
        </article>
      ))}
    </Page>
  );
}

const KINDS: [Memory["kind"], string][] = [
  ["preference", "취향"], ["value", "자주 쓰는 값"], ["task", "진행 중인 일"], ["done", "끝낸 일"],
];

export function MemoriesPage() {
  const { data, setData, error } = useLoad<Memory[]>(api.memories);
  const [failed, setFailed] = useState("");

  async function forget(id: string) {
    setFailed("");
    try {
      await api.forget(id);
      setData((list) => list?.filter((m) => m.id !== id));
    } catch (e) {
      setFailed(messageOf(e));
    }
  }

  return (
    <Page title="기억" back="#/list">
      {(error || failed) && <p class="error" role="alert">{error || failed}</p>}
      {data?.length === 0 && <p class="hint">대화에서 "기억해 줘"라고 말하면 여기에 모입니다.</p>}
      {KINDS.map(([kind, label]) => {
        const list = data?.filter((m) => m.kind === kind) ?? [];
        return list.length > 0 && (
          <section key={kind}>
            <h2>{label}</h2>
            {list.map((m) => <MemoryRow key={m.id} memory={m} onForget={() => forget(m.id)} />)}
          </section>
        );
      })}
    </Page>
  );
}

function MemoryRow({ memory, onForget }: { memory: Memory; onForget(): void }) {
  const [asking, setAsking] = useState(false);
  return (
    <div class="memory">
      <p><strong>{memory.key}</strong>{memory.value}</p>
      {asking
        ? <><button class="plain" onClick={() => setAsking(false)}>취소</button><button class="plain danger" onClick={onForget}>지우기</button></>
        : <button class="plain" aria-label={`${memory.key} 지우기`} onClick={() => setAsking(true)}>지우기</button>}
    </div>
  );
}
