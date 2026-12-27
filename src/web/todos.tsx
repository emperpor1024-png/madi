import { useState } from "preact/hooks";
import type { Todo } from "../shared/types";
import { api } from "./api";
import { Page, useAction, useLoad, when } from "./ui";

export function TodosPage() {
  const { data, setData, error: loadError } = useLoad<Todo[]>(api.todos);
  const { busy, error, run } = useAction();
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const open = data?.filter((t) => !t.done_at) ?? [];
  const done = data?.filter((t) => t.done_at) ?? [];
  const row = (todo: Todo) => (
    <TodoRow key={todo.id} todo={todo} busy={busy}
      onCheck={() => run(async () => setData(await api.finishTodo(todo.id, !todo.done_at)))}
      onRemove={() => run(async () => setData(await api.removeTodo(todo.id)))} />
  );

  return (
    <Page title="할 일" back="#/list">
      <form class="add" onSubmit={(e) => {
        e.preventDefault();
        void run(async () => { setData(await api.addTodo(title.trim(), due || null)); setTitle(""); setDue(""); });
      }}>
        <input aria-label="할 일" placeholder="할 일을 적어 주세요" maxLength={300} value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
        <div>
          <label>날짜<input type="date" value={due} onInput={(e) => setDue(e.currentTarget.value)} /></label>
          <button class="primary" disabled={busy || !title.trim()}>넣기</button>
        </div>
      </form>
      {(error || loadError) && <p class="error" role="alert">{error || loadError}</p>}
      {data && !open.length && <p class="hint">할 일이 없습니다. 대화에서 "내일까지 서류 내기 적어 둬"라고 말해도 됩니다.</p>}
      {open.map(row)}
      {done.length > 0 && <><h2>끝낸 일</h2>{done.map(row)}</>}
    </Page>
  );
}

export function TodoRow({ todo, busy, onCheck, onRemove }: { todo: Todo; busy: boolean; onCheck(): void; onRemove?(): void }) {
  const due = todo.due_on && dueLabel(todo.due_on, todo.due_at);
  return (
    <div class={todo.done_at ? "todo done" : "todo"}>
      <label>
        <input type="checkbox" checked={!!todo.done_at} disabled={busy} onChange={onCheck} />
        <span>
          {todo.title}
          {(due || todo.done_at || todo.outside) && (
            <small>
              {todo.done_at ? <>{when(todo.done_at)}에 끝냄</> : due && (due.late ? <b>{due.text}</b> : due.text)}
              {todo.outside && <span class="outside">외부 내용</span>}
            </small>
          )}
        </span>
      </label>
      {todo.done_at && onRemove && <button class="plain" disabled={busy} aria-label={`${todo.title} 지우기`} onClick={onRemove}>지우기</button>}
    </div>
  );
}

/** 날짜는 어디에서 보든 서울 기준이다. */
export function dueLabel(on: string, at: string | null, now = Date.now()): { text: string; late: boolean } {
  const seoul = new Date(now + 9 * 3_600_000).toISOString();
  const days = Math.round((Date.parse(on) - Date.parse(seoul.slice(0, 10))) / 86_400_000);
  const [, month, day] = on.split("-").map(Number);
  const name = days === 0 ? "오늘" : days === 1 ? "내일" : days === -1 ? "어제" : `${month}월 ${day}일`;
  const late = days < 0 || (days === 0 && !!at && at <= seoul.slice(11, 16));
  return { text: `${name}${at ? ` ${at}` : ""}까지${late ? ", 지남" : ""}`, late };
}
