import { z } from "zod";
import { CALENDAR, googleBatch, googleGet } from "../connections/google";
import { defineTool } from "../engine/tool";
import { UserError } from "../lib/errors";

const ZONE = "Asia/Seoul";
const DAY_MS = 86_400_000;
const MAX_DAYS = 92;
const MAX_CALENDARS = 10;
const MAX_EVENTS = 50;

interface CalendarEntry {
  id: string;
  summary?: string;
  summaryOverride?: string;
  selected?: boolean;
  primary?: boolean;
}

interface Event {
  summary?: string;
  status?: string;
  location?: string;
  description?: string;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: { email?: string; displayName?: string; self?: boolean }[];
}

const day = z.iso.date();
const at = (time?: { date?: string; dateTime?: string }) => time?.dateTime ?? time?.date ?? "";

export const listEvents = defineTool({
  name: "list_events",
  description: "Google 캘린더의 일정을 본다. 날짜는 서울 기준이고 to 날짜까지 포함한다.",
  label: "일정 보기",
  level: "read",
  needs: "google",
  input: z.object({
    from: day.describe("시작 날짜 YYYY-MM-DD"),
    to: day.describe("끝 날짜 YYYY-MM-DD. 하루만 볼 때는 from과 같게 한다."),
    query: z.string().max(100).default("").describe("제목, 장소, 참석자로 좁힐 때만"),
  }),
  async run({ from, to, query }, ctx) {
    const start = Date.parse(`${from}T00:00:00+09:00`);
    const end = Date.parse(`${to}T00:00:00+09:00`) + DAY_MS;
    if (end <= start) throw new UserError("끝 날짜가 시작 날짜보다 앞섭니다.");
    if (end - start > MAX_DAYS * DAY_MS) throw new UserError(`한 번에 ${MAX_DAYS}일까지만 볼 수 있습니다.`);
    const { token, scopes } = await ctx.access("google");
    if (!scopes.includes(CALENDAR)) throw new UserError("캘린더를 읽을 권한이 없습니다. 설정에서 구글을 다시 연결하고 캘린더 항목을 체크해 주세요.");

    const { items = [] } = await googleGet<{ items?: CalendarEntry[] }>(token,
      "/calendar/v3/users/me/calendarList?maxResults=100&fields=items(id,summary,summaryOverride,selected,primary)");
    const calendars = items.filter((c) => c.selected || c.primary)
      .sort((a, b) => Number(b.primary ?? false) - Number(a.primary ?? false)).slice(0, MAX_CALENDARS);
    const search = new URLSearchParams({
      singleEvents: "true", orderBy: "startTime", maxResults: String(MAX_EVENTS), timeZone: ZONE,
      timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(),
      fields: "items(summary,status,location,description,htmlLink,start,end,attendees(email,displayName,self))",
      ...(query ? { q: query } : {}),
    });
    const lists = await googleBatch<{ items?: Event[] }>(token, "calendar/v3",
      calendars.map((c) => `/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?${search}`));

    const events = lists.flatMap((list, i) => (list?.items ?? []).filter((e) => e.status !== "cancelled").map((e) => ({
      calendar: calendars[i]!.summaryOverride ?? calendars[i]!.summary ?? "",
      title: e.summary ?? "제목 없음", start: at(e.start), end: at(e.end),
      ...(e.location ? { location: e.location.slice(0, 200) } : {}),
      ...(e.description ? { description: e.description.replace(/<[^>]*>/g, " ").slice(0, 300) } : {}),
      ...(e.attendees ? { attendees: e.attendees.filter((a) => !a.self).slice(0, 10).map((a) => a.displayName ?? a.email) } : {}),
      link: e.htmlLink,
    }))).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    const shown = events.slice(0, MAX_EVENTS);
    const unread = calendars.filter((_, i) => !lists[i]).map((c) => c.summary);
    return {
      // 남이 보낸 초대가 섞일 수 있다.
      outsideText: events.length > 0,
      personal: true,
      data: {
        events: shown.map(({ link: _, ...e }) => e),
        note: "종일 일정의 end는 그 전날까지라는 뜻이다.",
        ...(events.length > shown.length || lists.some((l) => l?.items?.length === MAX_EVENTS) ? { more: "일정이 많아 일부만 나왔다. 기간을 좁혀 다시 본다." } : {}),
        ...(unread.length ? { unread_calendars: unread } : {}),
      },
      summary: `일정 ${events.length}건을 찾았습니다.`,
      sources: shown.flatMap((e) => (e.link ? [{ title: e.title, url: e.link }] : [])),
    };
  },
});
