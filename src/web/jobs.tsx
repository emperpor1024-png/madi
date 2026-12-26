import { useState } from "preact/hooks";
import type { JobView, Run } from "../shared/types";
import { api } from "./api";
import { Page, useAction, useLoad, when } from "./ui";

export function JobsPage() {
  const { data, setData, error } = useLoad<JobView[]>(api.jobs);
  return (
    <Page title="자동 작업" back="#/list">
      {error && <p class="error" role="alert">{error}</p>}
      {data?.length === 0 && <p class="hint">대화에서 "매일 아침 8시에 오늘 일정 정리해 줘"나 "새 메일 오면 알려 줘"라고 말하면 여기에 모입니다.</p>}
      {data?.map((job) => <JobRow key={job.id} job={job} onChange={setData} />)}
      {!!data?.length && <p class="hint">혼자 돌 때는 읽기만 합니다. 보내거나 고치는 일은 하지 않습니다.</p>}
    </Page>
  );
}

const status = (job: JobView) =>
  !job.enabled && job.last_status !== "running" ? (job.run_date && job.last_run_at ? "끝남" : "꺼짐")
    : job.last_status === "running" ? "하는 중"
    : job.last_status === "failed" ? "실패"
    : `다음 ${when(job.next_run_at, true)}`;

function JobRow({ job, onChange }: { job: JobView; onChange(list: JobView[]): void }) {
  const [asking, setAsking] = useState(false);
  const { busy, error, run } = useAction();
  const act = (action: "on" | "off" | "now") => run(async () => onChange(await api.setJob(job.id, action)));
  return (
    <section class="job">
      <div class="head">
        <h3>{job.title}</h3>
        <span class={job.enabled ? "on" : ""}>{status(job)}</span>
      </div>
      <p>{job.when}{job.last_run_at && <span class="last">마지막 {when(job.last_run_at, true)}{job.last_status === "same" ? ", 변동 없음" : ""}</span>}</p>
      <p class="hint">{job.detail}</p>
      {job.last_error && <p class="error">{job.last_error}</p>}
      <div class="links">
        {asking ? (
          <>
            <button class="plain" onClick={() => setAsking(false)}>취소</button>
            <button class="plain danger" disabled={busy} onClick={() => run(async () => onChange(await api.removeJob(job.id)))}>지우기</button>
          </>
        ) : (
          <>
            {job.chat_id && <a href={`#/c/${job.chat_id}`}>결과 보기</a>}
            {job.enabled && <button class="plain" disabled={busy} onClick={() => act("now")}>지금 하기</button>}
            {(job.enabled || job.last_status !== "running") && (job.enabled || !job.run_date || Date.parse(job.next_run_at) > Date.now()) && (
              <button class="plain" disabled={busy} onClick={() => act(job.enabled ? "off" : "on")}>{job.enabled ? "끄기" : "켜기"}</button>
            )}
            <button class="plain" onClick={() => setAsking(true)}>지우기</button>
          </>
        )}
      </div>
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}

const RESULTS: Record<Run["status"], string> = { running: "진행 중", succeeded: "", failed: "실패", unknown: "확인 필요" };

export function RunsPage() {
  const { data, setData, error: loadError } = useLoad<Run[]>(api.runs);
  const { busy, error, run } = useAction();
  const [started, setStarted] = useState("");
  const again = (id: string) => run(async () => {
    const { chat } = await api.retryRun(id);
    if (chat) return void (location.hash = `/c/${chat}`);
    setStarted(id);
    setData(await api.runs());
  });
  return (
    <Page title="실행 기록" back="#/list">
      {(error || loadError) && <p class="error" role="alert">{error || loadError}</p>}
      {data?.length === 0 && <p class="hint">아직 한 일이 없습니다.</p>}
      {data?.map((r) => (
        <article class="run" key={r.id}>
          <p><strong>{r.label}</strong>{r.approved && <span>승인함</span>}{RESULTS[r.status] && <b>{RESULTS[r.status]}</b>}<time>{when(r.started_at, true)}</time></p>
          {r.summary && <p class="hint">{r.summary}</p>}
          {started === r.id && <p>1분 안에 다시 합니다.</p>}
          {(r.retry || r.chat_id) && (
            <div class="links">
              {r.retry && <button class="plain" disabled={busy} onClick={() => again(r.id)}>다시 하기</button>}
              {r.chat_id && <a href={`#/c/${r.chat_id}`}>대화 보기</a>}
            </div>
          )}
        </article>
      ))}
      {!!data?.length && <p class="hint">최근 100개까지 보여 주고, 90일이 지나면 지웁니다. 자동 작업에서 변동이 없던 것은 적지 않습니다.</p>}
    </Page>
  );
}
