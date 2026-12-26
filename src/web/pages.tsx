import { useEffect, useState } from "preact/hooks";
import type { Approval, Chat, Memory, Note, ProviderState } from "../shared/types";
import { api } from "./api";
import { messageOf, Page, when } from "./ui";

function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => { load().then(setData, (e) => setError(messageOf(e))); }, []);
  return { data, setData, error };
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
      <nav class="rows">
        <a href="#/notes">메모</a>
        <a href="#/memories">기억</a>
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
          <footer><time>{when(note.created_at)}</time>{note.tags.map((t) => <span key={t}>{t}</span>)}</footer>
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

export function SettingsPage({ onSignedOut }: { onSignedOut(): void }) {
  const { data, setData, error } = useLoad<ProviderState[]>(api.providers);
  const section = (kind: ProviderState["kind"]) => data?.filter((p) => p.kind === kind)
    .map((p) => <Provider key={p.id} provider={p} onChange={setData} />);
  return (
    <Page title="설정" back="#/list">
      {error && <p class="error" role="alert">{error}</p>}
      <h2>AI 키</h2>
      {section("llm")}
      <h2>검색 키</h2>
      {section("search")}
      <p class="hint">키는 암호화해 서버에만 저장합니다. 저장한 뒤에는 다시 볼 수 없습니다.</p>
      <button class="plain" onClick={() => api.logout().finally(onSignedOut)}>로그아웃</button>
    </Page>
  );
}

function Provider({ provider, onChange }: { provider: ProviderState; onChange(list: ProviderState[]): void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { id, label, saved, active, models, model, kind } = provider;

  async function act(work: () => Promise<ProviderState[]>) {
    setBusy(true);
    setError("");
    try {
      onChange(await work());
      setEditing(false);
    } catch (e) {
      setError(messageOf(e));
    }
    setBusy(false);
  }

  return (
    <section class="provider">
      <div class="head">
        <h3>{label}</h3>
        <span class={saved ? "on" : ""}>{active ? "사용 중" : saved ? "저장됨" : "키 없음"}</span>
        <button class="plain" onClick={() => setEditing(!editing)}>{editing ? "닫기" : saved ? "키 바꾸기" : "키 넣기"}</button>
      </div>
      {saved && kind === "llm" && !editing && (
        <div class="model">
          <select aria-label={`${label} 모델`} value={model ?? models[0]} disabled={busy}
            onChange={(e) => { const next = e.currentTarget.value; void act(() => api.chooseModel(id, next)); }}>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          {!active && <button class="plain" disabled={busy} onClick={() => act(() => api.chooseModel(id, model ?? models[0]!))}>이 AI 쓰기</button>}
        </div>
      )}
      {editing && (
        <form onSubmit={(e) => {
          e.preventDefault();
          const key = String(new FormData(e.currentTarget as HTMLFormElement).get("key")).trim();
          void act(() => api.saveKey(id, key));
        }}>
          <label>{label} 키<input name="key" type="password" autocomplete="off" required minLength={10} /></label>
          <p class="hint"><a href={provider.keyUrl} target="_blank" rel="noreferrer">키 발급 페이지 열기</a></p>
          <div class="actions">
            {saved && <button type="button" disabled={busy} onClick={() => act(() => api.removeKey(id))}>키 지우기</button>}
            <button class="primary" disabled={busy}>{busy ? "확인하는 중" : "저장"}</button>
          </div>
        </form>
      )}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}
