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

export const LABELS: Record<Job["kind"], string> = {
  remind: "알림", brief: "정리해서 알리기", watch: "변동이 있을 때만 알리기", mail: "새 메일이 오면 알리기", github: "GitHub 변동 알리기",
};

/** 모델이 고르는 이름. 하는 일이 이름에 드러나야 헷갈리지 않는다. */
const KINDS = { say_text: "remind", research_and_report: "brief", watch_web: "watch", new_mail: "mail", github_changes: "github" } as const;

/** 쓰지 않는 칸을 비우지 않고 null로 채우는 모델이 있다. 막으면 Groq이 도구 호출을 통째로 거절해 다른 AI로 넘어가 늦어진다. */
const input = z.object({
  what: z.enum(["say_text", "research_and_report", "watch_web", "new_mail", "github_changes"])
    .describe("say_text 정한 문장을 그대로 알림. research_and_report 그때 일정, 메일, 날씨, 뉴스 등을 찾아 정리해서 알림. watch_web 가격이나 웹 소식이 바뀌면 알림. new_mail 새 메일이 오면 알림. github_changes 저장소의 이슈와 PR에 변동이 있으면 알림"),
  title: z.string().trim().min(1).max(60).describe("짧은 이름"),
  text: z.string().trim().min(1).max(1000).nullish().describe("say_text에서 알릴 문장"),
  task: z.string().trim().min(1).max(2000).nullish().describe("research_and_report와 watch_web에서 그때 할 일을 자세히"),
  mail_from: z.string().trim().max(200).nullish().describe("new_mail에서 보낸 사람을 정했을 때만. 이름이나 주소"),
  mail_words: z.string().trim().max(200).nullish().describe("new_mail에서 메일에 들어 있어야 할 말을 정했을 때만"),
  repo: z.string().trim().max(200).nullish().describe("github_changes의 저장소 이름"),
  repeat: z.enum(["once", "daily", "weekly", "interval"])
    .describe("once 한 번만('5분 뒤에', '내일 3시에'), daily 매일, weekly 정한 요일마다, interval 일정한 간격으로 확인. 되풀이하라는 말이 없으면 say_text와 research_and_report는 once, 나머지는 interval"),
  after_minutes: z.number().int().min(1).max(1440).nullish().describe("once에서 '몇 분 뒤', '몇 시간 뒤'라고 했을 때. 이때 at_time은 넣지 않는다"),
  at_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish().describe("서울 시각 HH:MM"),
  run_date: z.iso.date().nullish().describe("once의 날짜 YYYY-MM-DD. 비우면 그 시각이 처음 오는 날"),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullish().describe("weekly에서만. 0 일요일 ~ 6 토요일"),
  every_minutes: z.number().int().min(10).max(10080).nullish().describe("interval에서만. watch_web은 180부터, 나머지는 10부터. 사용자가 간격을 말하지 않았으면 비운다"),
});

const POLLING = { mail: 15, github: 15, watch: 720 };

/** 검색식을 사람이 읽을 말로 바꾼다. */
export const mailText = (query: string) => query.replace(/^in:inbox\s*/, "").replace(/from:"([^"]*)"/, "보낸 사람 $1").replace(/"/g, "") || "받은 메일 전체";

/** 종류에 맞는 칸을 읽는다. 잘못 고른 듯하면 어느 것을 골라야 하는지 알려 다시 고르게 한다. */
function detailOf(args: z.output<typeof input>): string {
  const need = (value: string | null | undefined, name: string) => {
    if (!value) throw new UserError(`${args.what}에는 ${name}이 필요합니다.`);
    return value;
  };
  switch (args.what) {
    case "say_text": {
      const text = need(args.text, "text");
      if (/(정리|요약|조사|검색|브리핑)\s*해\s*(서|줘|주|달)/.test(text)) throw new UserError("그때 찾아보고 정리할 일이면 research_and_report로 만들고 task에 할 일을 적는다.");
      return text;
    }
    case "research_and_report": return need(args.task, "task");
    case "watch_web": {
      const task = need(args.task, "task");
      if (/^[\w.-]+\/[\w.-]+$/.test(task) || (/저장소|깃허브|github/i.test(task) && !/커밋|commit/i.test(task))) throw new UserError("GitHub 저장소의 변동은 github_changes로 만들고 repo에 저장소 이름을 적는다.");
      return task;
    }
    case "new_mail": {
      // 검색식은 서버가 만든다. 모델이 쓴 문장을 그대로 검색하면 아무 메일도 걸리지 않는다.
      const quoted = (value: string) => `"${value.replace(/["\\]/g, " ").trim()}"`;
      return ["in:inbox", args.mail_from && `from:${quoted(args.mail_from)}`, args.mail_words && quoted(args.mail_words)].filter(Boolean).join(" ");
    }
    case "github_changes": return need(args.repo, "repo");
  }
}

/** 모델이 읽고 바로 고칠 수 있게 어느 칸을 어떻게 적을지까지 알려 준다. */
const TIMED = "몇 시에 할지 정해야 합니다. say_text와 research_and_report에는 interval을 쓸 수 없다. 시각을 들었으면 repeat는 once, daily, weekly 가운데 고르고 at_time에 HH:MM을, weekly면 weekdays도 적는다. 못 들었으면 몇 시인지 묻는다.";

function build({ title, ...given }: z.output<typeof input>) {
  const when = { ...given, weekdays: given.weekdays ?? [] };
  // "매주 수요일 7시"를 간격으로 적는 모델이 있다. 뜻이 분명하면 되묻지 않고 맞춘다.
  if (when.repeat === "interval" && when.at_time && ["say_text", "research_and_report"].includes(when.what)) {
    if (when.weekdays.length) when.repeat = "weekly";
    else if (when.every_minutes === 1440) when.repeat = "daily";
  }
  const kind = KINDS[when.what];
  const detail = detailOf({ title, ...when });
  const base = { kind, title, detail, every_minutes: null, at_time: when.at_time ?? null, weekdays: [] as number[], run_date: null as string | null };
  const now = Date.now();
  if (when.repeat === "interval") {
    if (kind === "remind" || kind === "brief") throw new UserError(TIMED);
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
  if (!when.at_time) throw new UserError(TIMED);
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
  if (job.kind === "mail") await gmail(ctx);
  if (job.kind === "github") {
    const { token, account } = await ctx.access("github");
    job.detail = fullName(job.detail, account);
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
      fields: [{ label: "이름", value: job.title }, { label: "하는 일", value: `${LABELS[job.kind]}\n${job.kind === "mail" ? mailText(job.detail) : job.detail}` }, { label: "언제", value: scheduleText(job) }],
      confirm: "만들기",
    };
  },
  async run(args, ctx) {
    const job = await prepare(args, ctx);
    await ctx.db.insert("jobs", job);
    const when = scheduleText(job);
    return {
      outsideText: false, data: { saved: true, what: LABELS[job.kind], when, note: "끄거나 지우는 것은 앱의 자동 작업 화면에서 한다. 알림은 설정에서 켜야 온다." },
      summary: "자동 작업을 만들었습니다.", report: `자동 작업을 만들었습니다.\n\n${job.title}\n${LABELS[job.kind]}\n${when}`,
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
