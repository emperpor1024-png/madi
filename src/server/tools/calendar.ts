import { z } from "zod";
import { CALENDAR, CALENDAR_WRITE, googleBatch, googleGet, googleWrite } from "../connections/google";
import { defineTool, sameAccount, type ToolContext, type ToolResult } from "../engine/tool";
import type { TodayEvent } from "../../shared/types";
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
  id: string;
  etag?: string;
  recurringEventId?: string;
  recurrence?: string[];
  extendedProperties?: { private?: Record<string, string> };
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
      fields: "items(id,summary,status,location,description,htmlLink,start,end,attendees(email,displayName,self))",
      ...(query ? { q: query } : {}),
    });
    const lists = await googleBatch<{ items?: Event[] }>(token, "calendar/v3",
      calendars.map((c) => `/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?${search}`));

    const events = lists.flatMap((list, i) => (list?.items ?? []).filter((e) => e.status !== "cancelled").map((e) => ({
      id: e.id, ...(calendars[i]!.primary ? {} : { calendar_id: calendars[i]!.id }),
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

/** 첫 화면에 보여 줄 오늘 일정. 아직 끝나지 않은 것만 준다. 연결하지 않았으면 빈 목록이다. */
export async function eventsToday(access: ToolContext["access"], now = Date.now()): Promise<TodayEvent[]> {
  const today = new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
  const { data, sources = [] } = await listEvents.run({ from: today, to: today, query: "" }, { access } as ToolContext);
  const { events } = data as { events: { title: string; start: string; end: string; location?: string }[] };
  return events.map(({ title, start, end, location }, i) => ({ title, start, end, location, link: sources.length === events.length ? sources[i]!.url : undefined }))
    .filter((e) => e.end.length === 10 || Date.parse(e.end) > now);
}

type Moment = { date: string | null; dateTime: string | null; timeZone?: string };

const moment = z.string().regex(/^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/);
const text = z.string().max(4000);

/** 서울 시각으로 읽는다. 2월 30일 같은 없는 날짜는 거른다. */
function parse(value: string): number {
  const full = value.length === 10 ? `${value}T00:00` : value;
  const time = Date.parse(`${full}:00+09:00`);
  if (Number.isNaN(time) || new Date(time + 9 * 3_600_000).toISOString().slice(0, 16) !== full) throw new UserError(`없는 날짜나 시각입니다: ${value}`);
  return time;
}

/** 종일 일정의 끝은 우리는 그날까지로, 구글은 다음 날로 적는다. */
function span(start: string, end: string): { start: Moment; end: Moment } {
  if (start.length !== end.length) throw new UserError("시작과 끝은 둘 다 날짜이거나 둘 다 시각이어야 합니다.");
  const [from, to] = [parse(start), parse(end)];
  if (start.length === 10) {
    if (to < from) throw new UserError("끝 날짜가 시작 날짜보다 앞섭니다.");
    return { start: { date: start, dateTime: null }, end: { date: new Date(to + DAY_MS + 9 * 3_600_000).toISOString().slice(0, 10), dateTime: null } };
  }
  if (to <= from) throw new UserError("끝 시각이 시작 시각보다 앞서거나 같습니다.");
  return {
    start: { date: null, dateTime: `${start}:00`, timeZone: ZONE },
    end: { date: null, dateTime: `${end}:00`, timeZone: ZONE },
  };
}

const DAY = new Intl.DateTimeFormat("ko-KR", { timeZone: ZONE, dateStyle: "full" });
const TIME = new Intl.DateTimeFormat("ko-KR", { timeZone: ZONE, timeStyle: "short" });

function describe(event: { start?: Partial<Moment>; end?: Partial<Moment> }): string {
  const { start, end } = event;
  if (start?.date && end?.date) {
    const first = DAY.format(parse(start.date));
    const last = DAY.format(parse(end.date) - DAY_MS);
    return first === last ? `${first} 종일` : `${first}부터 ${last}까지 종일`;
  }
  const time = (m?: Partial<Moment>) => {
    const value = m?.dateTime ?? "";
    return Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}+09:00`);
  };
  const [from, to] = [time(start), time(end)];
  if (Number.isNaN(from) || Number.isNaN(to)) return "시각을 알 수 없음";
  const [first, last] = [DAY.format(from), DAY.format(to)];
  return `${first} ${TIME.format(from)}부터 ${first === last ? "" : `${last} `}${TIME.format(to)}까지`;
}

async function writable(ctx: ToolContext) {
  const access = await ctx.access("google");
  if (!access.scopes.includes(CALENDAR_WRITE)) throw new UserError("일정을 쓸 권한이 없습니다. 설정에서 구글을 다시 연결하고 일정 항목을 체크해 주세요.");
  return access;
}

const eventPath = (calendar: string, id = "") => `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events${id && `/${encodeURIComponent(id)}`}`;

const written = (event: Event, what: string): ToolResult => ({
  outsideText: false,
  personal: true,
  data: { done: true, id: event.id },
  summary: what,
  report: `${what}\n\n${event.summary ?? "제목 없음"}\n${describe(event)}`,
  sources: event.htmlLink ? [{ title: event.summary ?? "일정", url: event.htmlLink }] : [],
});

/** 일정 번호로 승인 번호를 쓴다. 같은 번호로는 하나만 만들어지므로 두 번 추가되지 않는다. */
const eventId = (ctx: ToolContext) => ctx.approvalId!.replaceAll("-", "");

export const addEvent = defineTool({
  name: "add_event",
  description: "내 기본 캘린더에 일정을 추가한다. 끝을 말하지 않았으면 1시간으로 한다.",
  label: "일정 추가",
  level: "external",
  needs: "google",
  input: z.object({
    title: z.string().trim().min(1).max(300),
    start: moment.describe("서울 시각 YYYY-MM-DDTHH:MM. 종일이면 YYYY-MM-DD"),
    end: moment.describe("start와 같은 꼴. 종일이면 마지막 날"),
    location: text.optional(),
    description: text.optional(),
  }),
  async preview(args, ctx) {
    const { account } = await writable(ctx);
    return {
      title: "이 일정을 추가할까요?",
      fields: [
        { label: "제목", value: args.title },
        { label: "언제", value: describe(span(args.start, args.end)) },
        ...(args.location ? [{ label: "장소", value: args.location }] : []),
        ...(args.description ? [{ label: "설명", value: args.description }] : []),
        { label: "캘린더", value: account },
      ],
      confirm: "추가하기",
      pinned: account,
    };
  },
  async run({ title, start, end, location, description }, ctx) {
    const { token, account } = await writable(ctx);
    sameAccount(account, ctx);
    const event = await googleWrite<Event>(token, "POST", `${eventPath("primary")}?sendUpdates=none`, {
      id: eventId(ctx), summary: title, location, description, ...span(start, end),
    });
    return written(event, "일정을 추가했습니다.");
  },
  async verify(_, ctx) {
    const { token } = await writable(ctx);
    return written(await googleGet<Event>(token, eventPath("primary", eventId(ctx))), "일정을 추가했습니다.");
  },
});

export const editEvent = defineTool({
  name: "edit_event",
  description: "일정을 고친다. 먼저 list_events로 id를 찾는다. 바꿀 것만 넣는다. 시간을 옮길 때는 start와 end를 함께 넣는다.",
  label: "일정 수정",
  level: "external",
  needs: "google",
  input: z.object({
    id: z.string().regex(/^[\w-]{5,1024}$/),
    calendar_id: z.string().min(1).max(300).default("primary").describe("list_events에 calendar_id가 있을 때만"),
    title: z.string().trim().min(1).max(300).optional(),
    start: moment.optional(),
    end: moment.optional(),
    location: text.optional(),
    description: text.optional(),
  }),
  async preview(args, ctx) {
    const { token, account } = await writable(ctx);
    const now = await googleGet<Event>(token, eventPath(args.calendar_id, args.id));
    const change = patch(args);
    const compare = (label: string, before: string | undefined, after: string | undefined) =>
      (after === undefined || after === (before ?? "") ? [] : [{ label, value: `전: ${before || "없음"}\n후: ${after || "없음"}` }]);
    const changes = [
      ...compare("제목", now.summary, change.summary),
      ...compare("언제", describe(now), change.start && describe(change)),
      ...compare("장소", now.location, change.location),
      ...compare("설명", now.description, change.description),
    ];
    if (!changes.length) throw new UserError("바뀌는 것이 없습니다. 이미 그렇게 되어 있습니다.");
    if (!now.etag) throw new UserError("구글이 일정 정보를 다 주지 않았습니다. 다시 해 주세요.", 502);
    const others = now.attendees?.filter((a) => !a.self).length ?? 0;
    return {
      title: "이 일정을 고칠까요?",
      fields: [
        { label: "일정", value: `${now.summary ?? "제목 없음"}\n${describe(now)}` },
        ...changes,
        ...(now.recurrence ? [{ label: "반복", value: "반복되는 일정 전체가 바뀝니다." }]
          : now.recurringEventId ? [{ label: "반복", value: "반복되는 일정 중 이 한 번만 바뀝니다." }] : []),
        ...(others ? [{ label: "참석자", value: `${others}명. 마디가 따로 알리지 않습니다.` }] : []),
      ],
      confirm: "고치기",
      // 고칠 계정과, 카드에 보인 그대로의 일정에만 쓰게 둘 다 묶는다.
      pinned: `${account}\n${now.etag}`,
    };
  },
  async run(args, ctx) {
    const { token, account } = await writable(ctx);
    const [pinned, etag] = (ctx.pinned ?? "").split("\n") as [string, string];
    sameAccount(account, { ...ctx, pinned });
    const event = await googleWrite<Event>(token, "PATCH", `${eventPath(args.calendar_id, args.id)}?sendUpdates=none`,
      { ...patch(args), extendedProperties: { private: { madi: ctx.approvalId } } }, { "if-match": etag });
    return written(event, "일정을 고쳤습니다.");
  },
  async verify(args, ctx) {
    const { token } = await writable(ctx);
    const event = await googleGet<Event>(token, eventPath(args.calendar_id, args.id));
    return event.extendedProperties?.private?.madi === ctx.approvalId ? written(event, "일정을 고쳤습니다.") : null;
  },
});

function patch({ title, start, end, location, description }: { title?: string; start?: string; end?: string; location?: string; description?: string }) {
  if (!start !== !end) throw new UserError("시간을 옮기려면 시작과 끝을 함께 정해야 합니다.");
  return {
    ...(title === undefined ? {} : { summary: title }),
    ...(location === undefined ? {} : { location }),
    ...(description === undefined ? {} : { description }),
    ...(start && end ? span(start, end) : {}),
  } as { summary?: string; location?: string; description?: string; start?: Moment; end?: Moment };
}
