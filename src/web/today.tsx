import { useEffect, useState } from "preact/hooks";
import type { Approval, JobView, Todo } from "../shared/types";
import { api } from "./api";
import { TodoRow } from "./todos";
import { useAction, when } from "./ui";

const EXAMPLES = [
  "이번 주말 서울 날씨 찾아서 정리해 줘",
  "치과 예약은 1월 9일 3시라고 적어 둬",
  "나는 답을 세 줄 이내로 받는 게 좋아. 기억해 줘",
];
const MOST = 5;

const dateOf = (at: number | string) => new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric", weekday: "long" }).format(new Date(at));

/** 오늘까지이거나 이미 지난 것. 급한 것부터 온 순서를 그대로 둔다. */
export const dueToday = (todos: Todo[], now = Date.now()): Todo[] => {
  const today = new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
  return todos.filter((t) => !t.done_at && !!t.due_on && t.due_on <= today);
};
/** 오늘 안에 도는 자동 작업. 늘 살피는 것은 시각이 뜻이 없어 뺀다. */
export const runsToday = (jobs: JobView[], now = Date.now()): JobView[] =>
  jobs.filter((j) => j.enabled && j.at_time && Date.parse(j.next_run_at) > now && dateOf(j.next_run_at) === dateOf(now))
    .sort((a, b) => Date.parse(a.next_run_at) - Date.parse(b.next_run_at));

/** 새 대화의 첫 화면. 오늘 챙길 것을 먼저 보여 준다. */
export function Today({ onAsk }: { onAsk(text: string): void }) {
  const [todos, setTodos] = useState<Todo[]>();
  const [approvals, setApprovals] = useState<Approval[]>();
  const [jobs, setJobs] = useState<JobView[]>();
  const { busy, error, run } = useAction();

  useEffect(() => {
    // 하나가 늦거나 안 되어도 나머지는 보여 준다. 여기서 못 본 것은 각 화면에서 까닭과 함께 보인다.
    const load = () => {
      if (document.visibilityState !== "visible") return;
      void api.todos().then(setTodos, () => setTodos((old) => old ?? []));
      void api.pending().then(setApprovals, () => setApprovals((old) => old ?? []));
      void api.jobs().then(setJobs, () => setJobs((old) => old ?? []));
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => document.removeEventListener("visibilitychange", load);
  }, []);

  const due = dueToday(todos ?? []);
  const later = (todos ?? []).filter((t) => !t.done_at).length - Math.min(due.length, MOST);
  const soon = runsToday(jobs ?? []);
  const loaded = todos && approvals && jobs;
  const nothing = !due.length && !approvals?.length && !soon.length;

  return (
    <div class="today">
      <h1>{dateOf(Date.now())}</h1>
      {!!approvals?.length && (
        <nav class="rows waiting" aria-label="승인을 기다리는 일">
          {approvals.map((a) => <a key={a.id} href={`#/c/${a.chat_id}`}><span>{a.preview.title}</span><b>확인하기</b></a>)}
        </nav>
      )}
      {due.length > 0 && (
        <section aria-label="오늘까지 할 일">
          {due.slice(0, MOST).map((todo) => (
            <TodoRow key={todo.id} todo={todo} busy={busy} onCheck={() => run(async () => setTodos(await api.finishTodo(todo.id, true)))} />
          ))}
        </section>
      )}
      {soon.length > 0 && (
        <nav class="rows" aria-label="오늘 도는 자동 작업">
          {soon.slice(0, 3).map((job) => <a key={job.id} href="#/jobs"><span>{job.title}</span><time>{when(job.next_run_at)}</time></a>)}
        </nav>
      )}
      {error && <p class="error" role="alert">{error}</p>}
      {loaded && nothing && (
        <>
          <p class="calm">오늘 챙길 일이 없습니다.</p>
          {!later && <ul>{EXAMPLES.map((text) => <li key={text}><button onClick={() => onAsk(text)}>{text}</button></li>)}</ul>}
        </>
      )}
      {later > 0 && <a class="more" href="#/todos">{due.length ? "다른 할 일" : "남은 할 일"} {later}개</a>}
    </div>
  );
}
