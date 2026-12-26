import { z } from "zod";
import type { Job } from "../../shared/types";
import { githubGet } from "../connections/github";
import { defineTool, type ToolContext } from "../engine/tool";
import { aiRunsPerDay, MAX_AI_RUNS, nextRun, scheduleText, SEOUL_MS } from "../jobs/schedule";
import { UserError } from "../lib/errors";
import { fullName } from "./github";
import { gmail } from "./mail";

const MAX_JOBS = 20;
const MIN_WATCH_MINUTES = 180;

const LABELS: Record<Job["kind"], string> = {
  remind: "알림", brief: "정리해서 알리기", watch: "변동이 있을 때만 알리기", mail: "새 메일이 오면 알리기", github: "GitHub 변동 알리기",
};

const input = z.object({
  kind: z.enum(["remind", "brief", "watch", "mail", "github"])
    .describe("remind 정한 말을 알림, brief 때마다 조사하고 정리, watch 지난번과 달라졌을 때만 알림, mail 새 메일이 오면 알림, github 이슈와 PR 변동 알림"),
  title: z.string().trim().min(1).max(60).describe("짧은 이름"),
  detail: z.string().trim().min(1).max(2000)
    .describe("remind 알릴 말. brief와 watch 할 일을 자세히. mail Gmail 검색식(예: from:kim, 전체면 in:inbox). github 저장소 이름"),
  repeat: z.enum(["once", "daily", "weekly", "interval"])
    .describe("once 한 번만('5분 뒤에', '내일 3시에'), daily 매일, weekly 정한 요일마다, interval 일정한 간격으로 확인. 되풀이하라는 말이 없으면 remind와 brief는 once"),
  after_minutes: z.number().int().min(1).max(1440).optional().describe("once에서 '몇 분 뒤', '몇 시간 뒤'라고 했을 때. 이때 at_time은 넣지 않는다"),
  at_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("서울 시각 HH:MM"),
  run_date: z.iso.date().optional().describe("once의 날짜 YYYY-MM-DD. 비우면 그 시각이 처음 오는 날"),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]).describe("weekly에서만. 0 일요일 ~ 6 토요일"),
  every_minutes: z.number().int().min(10).max(10080).optional().describe("interval에서만. watch는 180부터, mail과 github는 10부터. 말이 없으면 비운다"),
});

const POLLING = { mail: 15, github: 15, watch: 720 };

function build({ kind, title, detail, ...when }: z.output<typeof input>) {
  const base = { kind, title, detail, every_minutes: null, at_time: when.at_time ?? null, weekdays: [] as number[], run_date: null as string | null };
  const now = Date.now();
  if (when.repeat === "interval") {
    if (kind === "remind" || kind === "brief") throw new UserError("몇 시에 할지 정해야 합니다.");
    const every_minutes = when.every_minutes ?? POLLING[kind];
    if (kind === "watch" && every_minutes < MIN_WATCH_MINUTES) throw new UserError("AI로 확인하는 일은 3시간보다 자주 할 수 없습니다. 새 메일이나 GitHub 변동은 10분마다 볼 수 있습니다.");
    // 간격으로 도는 일은 만들자마자 한 번 돌아 기준을 잡는다.
    return { ...base, at_time: null, every_minutes, next_run_at: new Date(now).toISOString() };
  }
  if (when.repeat === "once" && when.after_minutes) {
    const at = new Date(now + when.after_minutes * 60_000);
    const seoul = new Date(at.getTime() + SEOUL_MS).toISOString();
    return { ...base, at_time: seoul.slice(11, 16), run_date: seoul.slice(0, 10), next_run_at: at.toISOString() };
  }
  if (!when.at_time) throw new UserError("몇 시에 할지 정해야 합니다.");
  if (when.repeat === "weekly" && !when.weekdays.length) throw new UserError("무슨 요일에 할지 정해야 합니다.");
  const job = { ...base, weekdays: when.repeat === "weekly" ? when.weekdays : [], run_date: when.repeat === "once" ? when.run_date ?? null : null };
  const next = nextRun(job, now);
  if (!next) throw new UserError("이미 지난 때입니다.");
  if (when.repeat === "once") job.run_date = new Date(next + SEOUL_MS).toISOString().slice(0, 10);
  return { ...job, next_run_at: new Date(next).toISOString() };
}

/** 켜 둔 일이 너무 많아지지 않는지 미리 알려 준다. AI를 쓴 횟수의 실제 상한은 돌 때 DB가 지킨다(use_ai_run). */
export function checkRoom(jobs: Job[], added: Parameters<typeof aiRunsPerDay>[0]): void {
  const on = jobs.filter((j) => j.enabled);
  if (on.length >= MAX_JOBS) throw new UserError(`자동 작업은 ${MAX_JOBS}개까지 켤 수 있습니다. 쓰지 않는 것을 꺼 주세요.`);
  const runs = [...on, added].reduce((sum, j) => sum + aiRunsPerDay(j), 0);
  if (aiRunsPerDay(added) && runs > MAX_AI_RUNS) throw new UserError(`AI를 쓰는 자동 작업은 하루에 모두 합쳐 ${MAX_AI_RUNS}번까지입니다. 간격을 늘리거나 다른 것을 꺼 주세요.`);
}

async function prepare(args: z.output<typeof input>, ctx: ToolContext) {
  const job = build(args);
  if (args.kind === "mail") await gmail(ctx);
  if (args.kind === "github") {
    const { token, account } = await ctx.access("github");
    job.detail = fullName(args.detail, account);
    if (!/^[\w.-]+\/[\w.-]+$/.test(job.detail) || job.detail.includes("..")) throw new UserError("저장소 이름이 맞지 않습니다.");
    await githubGet(token, `/repos/${job.detail}`);
  }
  checkRoom(await ctx.db.select<Job>("jobs", { enabled: "eq.true" }), job);
  return job;
}

export const addJob = defineTool({
  name: "add_job",
  description: "정해진 때에 혼자 도는 일을 만든다. '내일 3시에 알려 줘', '매일 아침 정리해 줘', '바뀌면 알려 줘', '메일 오면 알려 줘'에 쓴다. 혼자 돌 때는 읽기만 한다. 캘린더에 넣어 달라는 말이면 add_event를 쓴다.",
  label: "자동 작업 만들기",
  level: "own",
  // 남이 쓴 글이 앞으로 되풀이될 일을 몰래 만들게 두지 않는다.
  afterOutsideText: "approve",
  input,
  async preview(args, ctx) {
    const job = await prepare(args, ctx);
    return {
      title: "이 자동 작업을 만들까요?",
      fields: [{ label: "이름", value: job.title }, { label: "하는 일", value: `${LABELS[job.kind]}\n${job.detail}` }, { label: "언제", value: scheduleText(job) }],
      confirm: "만들기",
    };
  },
  async run(args, ctx) {
    const job = await prepare(args, ctx);
    await ctx.db.insert("jobs", job);
    const when = scheduleText(job);
    return {
      outsideText: false, data: { saved: true, when, note: "끄거나 지우는 것은 앱의 자동 작업 화면에서 한다. 알림은 설정에서 켜야 온다." },
      summary: "자동 작업을 만들었습니다.", report: `자동 작업을 만들었습니다.\n\n${job.title}\n${when}`,
    };
  },
});

export const listJobs = defineTool({
  name: "list_jobs",
  description: "만들어 둔 자동 작업을 본다.",
  label: "자동 작업 보기",
  level: "read",
  input: z.object({}),
  async run(_, ctx) {
    const jobs = await ctx.db.select<Job>("jobs", { order: "created_at.desc", limit: 30 });
    return {
      outsideText: false,
      data: { jobs: jobs.map((j) => ({ title: j.title, kind: LABELS[j.kind], detail: j.detail.slice(0, 200), when: scheduleText(j), on: j.enabled, last_run_at: j.last_run_at, last_error: j.last_error })) },
      summary: `자동 작업 ${jobs.length}개를 찾았습니다.`,
    };
  },
});
