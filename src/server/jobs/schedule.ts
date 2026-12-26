import type { Job } from "../../shared/types";

const DAY_MS = 86_400_000;
export const SEOUL_MS = 9 * 3_600_000;

type Schedule = Pick<Job, "every_minutes" | "at_time" | "weekdays" | "run_date">;

/** 다음에 돌 시각. 한 번만 도는 일이 이미 지났으면 null. 서울은 서머타임이 없어 9시간만 더하면 된다. */
export function nextRun(schedule: Schedule, now: number): number | null {
  if (schedule.every_minutes) return now + schedule.every_minutes * 60_000;
  const at = (date: string) => Date.parse(`${date}T${schedule.at_time}:00+09:00`);
  if (schedule.run_date) return at(schedule.run_date) > now ? at(schedule.run_date) : null;
  for (let i = 0; i <= 7; i++) {
    const day = new Date(now + SEOUL_MS + i * DAY_MS);
    const time = at(day.toISOString().slice(0, 10));
    if (time > now && (!schedule.weekdays.length || schedule.weekdays.includes(day.getUTCDay()))) return time;
  }
  return null;
}

const DAYS = ["일", "월", "화", "수", "목", "금", "토"];

export function scheduleText({ every_minutes, at_time, weekdays, run_date }: Schedule): string {
  if (every_minutes) {
    return every_minutes % 1440 === 0 ? `${every_minutes / 1440}일마다`
      : every_minutes % 60 === 0 ? `${every_minutes / 60}시간마다` : `${every_minutes}분마다`;
  }
  const [hour, minute] = at_time!.split(":").map(Number) as [number, number];
  const time = `${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}시${minute ? ` ${minute}분` : ""}`;
  if (run_date) return `${Number(run_date.slice(5, 7))}월 ${Number(run_date.slice(8, 10))}일 ${time}에 한 번`;
  return weekdays.length ? `매주 ${[...weekdays].sort().map((d) => DAYS[d]).join(", ")}요일 ${time}` : `매일 ${time}`;
}

/** Groq 무료는 하루 100번 요청할 수 있고, 한 번 도는 데 보통 2~3번 쓴다. 대화할 몫을 남긴다. */
export const MAX_AI_RUNS = 16;

/** AI를 쓰는 일이 하루에 몇 번 도는지. AI 무료 한도를 혼자 다 쓰지 않게 만들 때 센다. */
export function aiRunsPerDay(job: Schedule & Pick<Job, "kind">): number {
  if (job.kind !== "brief" && job.kind !== "watch") return 0;
  return job.every_minutes ? 1440 / job.every_minutes : 1;
}
