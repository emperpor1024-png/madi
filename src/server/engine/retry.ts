import type { Job, Run } from "../../shared/types";
import { checkRoom } from "../tools/jobs";
import type { Db } from "../lib/db";
import { UserError } from "../lib/errors";
import type { Gate } from "./gate";

export interface RunRow {
  id: string;
  tool: string;
  status: Run["status"];
  input: { job?: string; retried?: boolean };
  output: { summary?: string } | null;
  error: string | null;
  approval_id: string | null;
  chat_id: string | null;
  started_at: string;
}

type JobState = Pick<Job, "id" | "last_status" | "enabled" | "run_date">;

/** 다시 만들 카드의 인자가 남아 있는 승인들. 다시 했거나 이레가 지나면 비어 있다(clean_up). */
export async function redoable(server: Db, userId: string): Promise<Set<string>> {
  const rows = await server.select<{ id: string }>("approvals", { select: "id", user_id: `eq.${userId}`, status: "eq.failed", args: "neq.{}", limit: 100 });
  return new Set(rows.map((r) => r.id));
}

/** 실패로 확정된 것만 다시 할 수 있다. 결과를 모르는 것은 이미 나갔을 수 있어 넣지 않는다. */
export function retryOf(run: RunRow, jobs: JobState[], cards: Set<string>): Run["retry"] {
  if (run.status !== "failed") return null;
  if (run.approval_id) return run.chat_id && cards.has(run.approval_id) ? "card" : null;
  const job = jobs.find((j) => j.id === run.input.job);
  // 되풀이되는 일을 일부러 껐으면 다시 켜지 않는다.
  return !run.input.retried && job && job.last_status === "failed" && (job.enabled || job.run_date) ? "job" : null;
}

/** 한 기록은 한 번만 다시 한다. 두 번 눌러도 먼저 표시를 바꾼 하나만 지나간다. */
export async function retry(deps: { db: Db; server: Db; gate: Gate; userId: string }, id: string): Promise<{ chat: string | null }> {
  const { db, server, userId } = deps;
  const [[run], jobs, cards] = await Promise.all([
    server.select<RunRow>("runs", { id: `eq.${id}`, user_id: `eq.${userId}` }),
    db.select<Job>("jobs", { limit: 100 }),
    redoable(server, userId),
  ]);
  const kind = run && retryOf(run, jobs, cards);
  if (!kind) throw new UserError("다시 할 수 없는 기록입니다.", 409);
  if (kind === "card") return { chat: await newCard(deps, run) };

  const job = jobs.find((j) => j.id === run.input.job)!;
  if (!job.enabled) checkRoom(jobs, job);
  const [taken] = await server.update("runs", { id: `eq.${id}`, user_id: `eq.${userId}`, input: `eq.${JSON.stringify(run.input)}` }, { input: { ...run.input, retried: true } });
  if (!taken) throw new UserError("이미 다시 했습니다.", 409);
  await db.update("jobs", { id: `eq.${job.id}` }, { enabled: true, next_run_at: new Date().toISOString() });
  return { chat: null };
}

/** 보내는 일은 바로 하지 않고, 지금 상태로 새 카드를 만들어 다시 승인받는다. 옛 승인의 인자를 비우는 것이 "다시 했다"는 표시다. */
async function newCard({ db, server, gate, userId }: Parameters<typeof retry>[0], run: RunRow): Promise<string> {
  const mine = { id: `eq.${run.approval_id}`, user_id: `eq.${userId}`, status: "eq.failed" };
  const [old] = await server.select<{ tool: string; args: object }>("approvals", { ...mine, select: "tool,args" });
  const [taken] = await server.update("approvals", { ...mine, args: "neq.{}" }, { args: {} });
  if (!old || !taken) throw new UserError("이미 다시 했습니다.", 409);
  // 승인 없이는 어떤 도구도 실행되지 않도록 가장 조심스러운 상태로 부른다.
  const outcome = await gate.request(old.tool, JSON.stringify(old.args), { chatId: run.chat_id, sawOutsideText: true, sawPersonal: true, cardOnly: true });
  if (outcome.kind !== "approval") {
    await server.update("approvals", mine, { args: old.args }).catch((e) => console.error("retry", run.id, e));
    throw new UserError(outcome.kind === "error" ? outcome.message : "다시 하지 못했습니다.");
  }
  // 이 글을 남기지 못해도 카드는 대화 끝에 보인다.
  await db.insert("messages", { chat_id: run.chat_id, role: "assistant", content: "다시 할 내용입니다. 카드에서 확인해 주세요.", meta: { approvals: [outcome.approval.id] } })
    .catch((e) => console.error("retry", run.id, e));
  return run.chat_id!;
}
