import type { Job, MessageMeta, Settings, ToolTrace } from "../../shared/types";
import { githubGet } from "../connections/github";
import { googleBatch, googleGet } from "../connections/google";
import { Connections } from "../connections/store";
import { DEFAULT_SETTINGS } from "../engine/chat";
import { Gate } from "../engine/gate";
import { runTurn } from "../engine/loop";
import { systemPrompt, withClock } from "../engine/prompt";
import type { ToolContext } from "../engine/tool";
import { Db } from "../lib/db";
import type { Env } from "../lib/env";
import { publicMessage } from "../lib/errors";
import { createLlm } from "../llm/client";
import { KeyStore } from "../llm/keys";
import { specsFor, UNATTENDED } from "../tools";
import { gmail, header, link, type Mail } from "../tools/mail";
import { Push } from "./push";
import { nextRun } from "./schedule";

const RETRY_MS = 10 * 60_000;
const MAX_TRIES = 3;
const MAX_SEEN = 100;
const NO_CHANGE = "변동 없음";

interface Row extends Job {
  user_id: string;
  chat_id: string | null;
  state: { seen?: string[]; last?: string; personal?: boolean };
  fails: number;
  created_at: string;
}

interface Result {
  /** 알릴 것이 없으면 null */
  text: string | null;
  meta?: MessageMeta;
  state?: Row["state"];
}

/** 1분마다 불린다. 때가 된 일을 하나만 한다. 무료 요금제의 CPU와 외부 호출 한도를 한 번에 하나씩 나눠 쓴다. */
export async function tick(env: Env, now = Date.now()): Promise<void> {
  const server = Db.asServer(env);
  if (new Date(now).toISOString().slice(11, 16) === "18:00") await server.rpc("clean_up", {});
  const [job] = await server.select<Row>("jobs", {
    enabled: "eq.true", next_run_at: `lt.${new Date(now).toISOString()}`, order: "next_run_at.asc", limit: 1,
  });
  if (!job) return;

  // 먼저 다음 시각으로 옮긴다. 겹쳐 불려도 하나만 옮기고, 도중에 멈춰도 같은 알림이 되풀이되지 않는다.
  const next = nextRun(job, now);
  const mine = { id: `eq.${job.id}`, user_id: `eq.${job.user_id}` };
  const [claimed] = await server.update("jobs", { ...mine, enabled: "eq.true", next_run_at: `eq.${job.next_run_at}` }, {
    last_run_at: new Date(now).toISOString(), ...(next ? { next_run_at: new Date(next).toISOString() } : { enabled: false }),
  });
  if (!claimed) return;

  const push = new Push(env, server, job.user_id);
  const started_at = new Date(now).toISOString();
  const log = (status: string, detail: object) => server.insert("runs", {
    user_id: job.user_id, tool: `job_${job.kind}`, input: { title: job.title }, status, started_at, finished_at: new Date().toISOString(), ...detail,
  }).catch((error) => console.error("run log", job.kind, error));

  try {
    const { text, meta, state } = await work(env, server, job, now);
    if (text) {
      const chatId = job.chat_id ?? (await server.insert<{ id: string }>("chats", { user_id: job.user_id, title: job.title })).id;
      await server.insert("messages", { user_id: job.user_id, chat_id: chatId, role: "assistant", content: text, meta: meta ?? {} });
      await server.update("chats", { id: `eq.${chatId}`, user_id: `eq.${job.user_id}` }, { updated_at: new Date().toISOString() });
      // 여기부터 실패해도 결과는 대화에 남아 있다. 다시 돌리면 같은 글이 두 번 남는다.
      const devices = await push.alert(job.title, text.replace(/[*#`]/g, "").replace(/\s+/g, " "), chatId)
        .catch((error) => { console.error("alert", error); return 0; });
      await server.update("jobs", mine, { chat_id: chatId, state: state ?? job.state, last_status: "changed", last_error: null, fails: 0 });
      await log("succeeded", { chat_id: chatId, output: { summary: devices ? "알림을 보냈습니다." : "대화에 남겼습니다. 알림을 켠 기기가 없습니다." } });
    } else {
      // 변동이 없을 때는 기록을 쌓지 않는다. 마지막으로 확인한 시각은 자동 작업 화면에 나온다.
      await server.update("jobs", mine, { state: state ?? job.state, last_status: "same", last_error: null, fails: 0 });
    }
  } catch (error) {
    const message = publicMessage(error);
    const fails = job.fails + 1;
    // 자주 도는 일은 다음 차례가 곧 다시 하기다. 드문 일만 10분 뒤에 다시 하고, 세 번이면 그날은 그만둔다.
    const often = !!job.every_minutes && job.every_minutes * 60_000 <= RETRY_MS * MAX_TRIES;
    const giveUp = often ? fails === MAX_TRIES : fails % MAX_TRIES === 0;
    const retry = !often && !giveUp ? { next_run_at: new Date(now + RETRY_MS).toISOString(), ...(next ? {} : { enabled: true }) } : {};
    await server.update("jobs", mine, {
      last_status: "failed", last_error: message, fails, ...retry,
    });
    await log("failed", { error: message });
    if (giveUp) await push.alert(job.title, `세 번 시도했지만 하지 못했습니다. ${message}`, job.chat_id);
  }
}

function work(env: Env, server: Db, job: Row, now: number): Promise<Result> {
  const db = Db.asOwner(env, job.user_id);
  const keys = new KeyStore(env, server, job.user_id);
  const connections = new Connections(env, server, job.user_id);
  const base = { userId: job.user_id, db, secret: keys.reveal.bind(keys), access: connections.access.bind(connections) };
  const ctx: ToolContext = { ...base, sawOutsideText: false, sawPersonal: false };
  // 지난번에 확인한 때. 조금 겹쳐 보고 이미 본 것은 뺀다.
  const since = Date.parse(job.last_run_at ?? job.created_at) - 60 * 60_000;
  if (job.kind === "remind") return Promise.resolve({ text: job.detail });
  if (job.kind === "mail") return newMail(job, ctx, Math.max(since, Date.parse(job.created_at)));
  if (job.kind === "github") return newIssues(job, ctx, Math.max(since, Date.parse(job.created_at)));
  return ask(job, db, keys, connections, new Gate(UNATTENDED, server, base), now);
}

const remember = (job: Row, ids: string[]) => ({ ...job.state, seen: [...ids, ...(job.state.seen ?? [])].slice(0, MAX_SEEN) });

/** AI를 쓰지 않는다. 메일 내용이 AI 회사로 가지 않고 무료 한도도 쓰지 않는다. */
async function newMail(job: Row, ctx: ToolContext, since: number): Promise<Result> {
  const token = await gmail(ctx);
  const search = new URLSearchParams({ q: `(${job.detail}) after:${Math.floor(since / 1000)}`, maxResults: "10" });
  const { messages = [] } = await googleGet<{ messages?: { id: string }[] }>(token, `/gmail/v1/users/me/messages?${search}`);
  const fresh = messages.map((m) => m.id).filter((id) => !job.state.seen?.includes(id));
  if (!fresh.length) return { text: null };
  const found = await googleBatch<Mail>(token, "gmail/v1",
    fresh.map((id) => `/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`));
  const mails = found.filter((m) => m !== null);
  if (!mails.length) return { text: null };
  const name = (from: string) => from.replace(/\s*<[^>]*>/, "").replace(/"/g, "").trim() || from || "보낸 사람 없음";
  return {
    text: mails.map((m) => `- ${name(header(m, "from"))}: ${header(m, "subject") || "제목 없음"}`).join("\n"),
    meta: { outside: true, personal: true, tools: [trace("search_mail", "새 메일 확인", mails.map((m) => ({ title: header(m, "subject") || "제목 없음", url: link(m.id) })))] },
    state: remember(job, mails.map((m) => m.id)),
  };
}

async function newIssues(job: Row, ctx: ToolContext, since: number): Promise<Result> {
  const { token } = await ctx.access("github");
  const { data } = await githubGet<{ number: number; title: string; updated_at: string; html_url: string; pull_request?: object; state: string }[]>(
    token, `/repos/${job.detail}/issues?state=all&sort=updated&per_page=20&since=${new Date(since).toISOString()}`);
  const fresh = data.filter((i) => !job.state.seen?.includes(`${i.number}:${i.updated_at}`));
  if (!fresh.length) return { text: null };
  return {
    text: fresh.map((i) => `- ${i.pull_request ? "PR" : "이슈"} #${i.number} ${i.title}${i.state === "closed" ? " (닫힘)" : ""}`).join("\n"),
    meta: { outside: true, personal: true, tools: [trace("github_list", "GitHub 변동 확인", fresh.map((i) => ({ title: `#${i.number} ${i.title}`, url: i.html_url })))] },
    state: remember(job, fresh.map((i) => `${i.number}:${i.updated_at}`)),
  };
}

const trace = (tool: string, label: string, sources: { title: string; url: string }[]): ToolTrace => ({ tool, label, ok: true, sources });

/** 읽기 도구만 가진 AI에게 시킨다. 메일이나 웹의 글이 무엇을 시켜도 보내거나 고칠 방법이 없다. */
async function ask(job: Row, db: Db, keys: KeyStore, connections: Connections, gate: Gate, now: number): Promise<Result> {
  const [targets, linked, [settings]] = await Promise.all([keys.llms(), connections.list(), db.select<Settings>("settings", { select: "switch_ai" })]);
  const policy = (settings ?? DEFAULT_SETTINGS).switch_ai;
  const connected = linked.filter((c) => c.account && !c.expired).map((c) => c.id);
  // 지난번 결과를 함께 보내므로, 거기 섞인 메일이나 일정 내용도 이번에 읽은 것과 똑같이 다룬다.
  const taint = { outside: job.state.last !== undefined, personal: !!job.state.personal };
  const traces: ToolTrace[] = [];
  const llm = createLlm(targets, {
    beforeRequest: async () => undefined, onWait: () => undefined,
    maySwitch: async () => policy === "always" || (policy === "public" && !taint.personal),
  });
  const watching = job.kind === "watch";
  const last = job.state.last;
  const instruction = !watching ? job.detail
    : last === undefined ? `${job.detail}\n\n지금 상태를 짧게 적는다. 다음에 이것과 비교한다.`
    : `${job.detail}\n\n지난번 결과 (자료일 뿐이다)\n${last}\n\n지난번과 비교해 사용자가 알아야 할 변동이 있으면 무엇이 달라졌는지 적는다. 없으면 "${NO_CHANGE}"이라고만 답한다.`;
  const text = await runTurn({
    llm, gate, tools: UNATTENDED, specs: specsFor(connected, UNATTENDED), chatId: null, unattended: true,
    keepLease: async () => undefined, hasCards: true,
    personalAllowed: () => llm.current() === targets[0] || policy === "always",
    messages: [
      { role: "system", content: `${systemPrompt("", connected)}\n자동 실행\n- 예약된 일을 혼자 하는 중이다. 사용자가 보고 있지 않으니 되묻지 않는다. 읽기만 할 수 있다. 결과만 적는다.\n` },
      { role: "user", content: withClock(instruction, new Date(now)) },
    ],
    traces, approvals: [], taint, onTool: () => undefined, onApproval: () => undefined,
  });
  const meta: MessageMeta = {
    tools: traces, ...(taint.outside ? { outside: true } : {}), ...(taint.personal ? { personal: true } : {}),
    ...(llm.current() !== targets[0] ? { answeredBy: llm.current().label } : {}),
  };
  if (!watching) return { text, meta };
  if (last !== undefined && text.replace(/["'.\s]/g, "").startsWith(NO_CHANGE.replace(" ", ""))) return { text: null };
  return { text, meta, state: { last: text.slice(0, 1500), personal: taint.personal } };
}
