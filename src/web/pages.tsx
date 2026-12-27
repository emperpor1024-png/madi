import { useState } from "preact/hooks";
import type { Approval, Chat, Memory, Note } from "../shared/types";
import { api } from "./api";
import { Icon, messageOf, Page, useLoad, when } from "./ui";

const PLACES = [
  ["#/todos", "할 일", "M4 7l2 2 3-4M4 16l2 2 3-4M13 7h7M13 16h7"],
  ["#/notes", "메모", "M6 4h9l4 4v12H6zM10 12h5M10 16h5"],
  ["#/memories", "기억", "M7 4h10v16l-5-4-5 4z"],
  ["#/jobs", "자동 작업", "M12 7v5l3 2M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z"],
  ["#/runs", "실행 기록", "M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1"],
  ["#/settings", "설정", "M4 8h9M17 8h3M4 16h3M11 16h9M15 6v4M9 14v4"],
] as const;

/** 지난 대화를 며칠 전인지로 묶는다. 이미 최근 순서로 온다. */
export function byAge(chats: Chat[], now = new Date()): [string, Chat[]][] {
  const start = (daysAgo: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
  const ages: [string, number][] = [["오늘", start(0)], ["어제", start(1)], ["지난 7일", start(7)], ["그 전", 0]];
  const groups = new Map<string, Chat[]>();
  for (const chat of chats) {
    const [age] = ages.find(([, from]) => Date.parse(chat.updated_at) >= from)!;
    groups.set(age, [...(groups.get(age) ?? []), chat]);
  }
  return [...groups];
}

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
      <nav class="places">
        {PLACES.map(([href, name, icon]) => <a key={href} href={href}><Icon d={icon} />{name}</a>)}
      </nav>
      {error && <p class="error" role="alert">{error}</p>}
      {data?.length === 0 && <p class="hint">아직 대화가 없습니다.</p>}
      {byAge(data ?? []).map(([age, chats]) => (
        <section key={age}>
          <h2>{age}</h2>
          <nav class="rows">
            {chats.map((chat) => <a key={chat.id} href={`#/c/${chat.id}`}><span>{chat.title}</span><time>{when(chat.updated_at)}</time></a>)}
          </nav>
        </section>
      ))}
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
