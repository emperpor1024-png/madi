import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { Approval, Chat, ChatEvent, Job, JobView, Memory, Message, MessageMeta, Note, Run, Settings, Todo } from "../shared/types";
import { answer, DEFAULT_SETTINGS } from "./engine/chat";
import { ConnectionExpired } from "./connections/google";
import { Connections } from "./connections/store";
import { Gate } from "./engine/gate";
import { redoable, retry, retryOf, type RunRow } from "./engine/retry";
import { withoutTag } from "./engine/prompt";
import { openTurn } from "./engine/turn";
import { Push } from "./jobs/push";
import { tick } from "./jobs/run";
import { nextRun, scheduleText } from "./jobs/schedule";
import { login, loginWithLink, loginWithPasskey, logout, logoutOthers, requireSession } from "./lib/auth";
import { askPasskeys, type Challenge, passkeyState } from "./lib/passkeys";
import { Db } from "./lib/db";
import { type App, type Env, missingSettings } from "./lib/env";
import { publicMessage, UserError } from "./lib/errors";
import { KeyStore } from "./llm/keys";
import { TOOLS } from "./tools";
import { eventsToday } from "./tools/calendar";
import { checkRoom, LABELS, mailText } from "./tools/jobs";
import { addTodos, openTodos } from "./tools/todos";
import { isDone } from "../shared/voice";
import { count, LIGHT_PARTS, PARTS, rangeOf, type Part } from "../shared/butler-files";
import { answerCall, calls, transcribe } from "./voice";

const app = new Hono<App>().basePath("/api");

app.use(async (c, next) => {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
  // 다른 사이트에서 보낸 변경 요청을 막는다. 쿠키의 SameSite=Strict와 함께 두 겹이다.
  if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("origin") !== new URL(c.req.url).origin) {
    throw new UserError("허용되지 않은 요청입니다.", 403);
  }
  const missing = missingSettings(c.env);
  if (missing.length) {
    throw new UserError(`서버 설정이 끝나지 않았습니다. Cloudflare의 madi 설정에 ${missing.join(", ")} 값을 넣어 주세요.`, 503);
  }
  await next();
});

app.onError((error, c) => {
  const status = error instanceof UserError ? error.status : 500;
  return c.json({ error: publicMessage(error) }, status);
});

async function body<S extends z.ZodType>(c: Context<App>, schema: S): Promise<z.output<S>> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new UserError("입력한 내용을 확인해 주세요.");
  return parsed.data;
}

function id(c: Context<App>): string {
  const value = c.req.param("id") ?? "";
  if (!z.uuid().safeParse(value).success) throw new UserError("찾을 수 없습니다.", 404);
  return value;
}

function services(c: Context<App>) {
  const { userId, accessToken } = c.get("session");
  const db = Db.asUser(c.env, accessToken);
  const server = Db.asServer(c.env);
  const keys = new KeyStore(c.env, server, userId);
  const connections = new Connections(c.env, server, userId);
  const gate = new Gate(TOOLS, server, {
    userId, db, secret: (provider) => keys.reveal(provider), access: (provider) => connections.access(provider),
  });
  return { db, keys, gate, connections, push: new Push(c.env, server, userId) };
}

const OAUTH_COOKIE = "__Host-madi_oauth";
const googleRedirect = (c: Context<App>) => `${new URL(c.req.url).origin}/api/oauth/google/callback`;

// 주소 기준으로만 센다. 계정 기준으로 세면 남이 일부러 틀려서 주인을 못 들어오게 할 수 있다.
async function limitLogin(c: Context<App>) {
  const { success } = await c.env.LOGIN_LIMIT.limit({ key: c.req.header("cf-connecting-ip") ?? "unknown" });
  if (!success) throw new UserError("시도가 너무 잦습니다. 1분 뒤에 다시 해 주세요.", 429);
}

const PasskeyAnswer = z.object({ challenge_id: z.uuid(), credential: z.looseObject({ id: z.string().max(2000) }) });

app.post("/login", async (c) => {
  const { email, password } = await body(c, z.object({ email: z.email(), password: z.string().min(1).max(200) }));
  await limitLogin(c);
  await login(c, email, password);
  return c.json({ ok: true });
});

app.post("/login/link", async (c) => {
  await limitLogin(c);
  await loginWithLink(c, await body(c, z.object({ access_token: z.string().max(5000), refresh_token: z.string().max(500) })));
  return c.json({ ok: true });
});

app.post("/login/passkey/start", async (c) => {
  await limitLogin(c);
  return c.json(await (await askPasskeys(c.env, "POST", "/authentication/options", undefined, {})).json() as Challenge);
});

app.post("/login/passkey", async (c) => {
  await limitLogin(c);
  await loginWithPasskey(c, await body(c, PasskeyAnswer));
  return c.json({ ok: true });
});

app.post("/logout", async (c) => {
  await logout(c);
  return c.json({ ok: true });
});

// 구글에서 돌아오는 요청에는 로그인 쿠키(Strict)가 오지 않는다. 시작할 때 심은 짧은 쿠키로 같은 브라우저인지 확인한다.
app.get("/oauth/google/callback", async (c) => {
  const browser = getCookie(c, OAUTH_COOKIE);
  deleteCookie(c, OAUTH_COOKIE, { path: "/", secure: true });
  c.header("referrer-policy", "no-referrer");
  const { code, state, error } = c.req.query();
  try {
    if (error) throw new UserError(error === "access_denied" ? "구글 연결을 취소했습니다." : "구글이 연결을 거절했습니다.");
    if (!browser || !code || !state) throw new UserError("연결을 시작한 브라우저가 아니거나 시간이 지났습니다.");
    await Connections.finishGoogle(c.env, Db.asServer(c.env), { code, state, browser, redirectUri: googleRedirect(c) });
    return c.redirect("/#/settings");
  } catch (failure) {
    const message = failure instanceof ConnectionExpired ? "구글이 연결 확인을 거절했습니다. 다시 시도해 주세요." : publicMessage(failure);
    return c.redirect(`/#/settings?error=${encodeURIComponent(message)}`);
  }
});

// 이 아래의 모든 주소는 로그인해야 쓸 수 있다.
app.use(async (c, next) => {
  c.set("session", await requireSession(c));
  await next();
});

app.post("/logout/others", async (c) => {
  await logoutOthers(c.env, c.get("session"));
  return c.json({ ok: true });
});

app.get("/passkeys", async (c) => c.json(await passkeyState(c.env, c.get("session").accessToken)));

app.post("/passkeys/start", async (c) =>
  c.json(await (await askPasskeys(c.env, "POST", "/registration/options", c.get("session").accessToken, {})).json() as Challenge));

app.post("/passkeys", async (c) => {
  const { accessToken } = c.get("session");
  await askPasskeys(c.env, "POST", "/registration/verify", accessToken, await body(c, PasskeyAnswer));
  return c.json(await passkeyState(c.env, accessToken));
});

app.delete("/passkeys/:id", async (c) => {
  const { accessToken } = c.get("session");
  await askPasskeys(c.env, "DELETE", `/${id(c)}`, accessToken);
  return c.json(await passkeyState(c.env, accessToken));
});

app.get("/chats", async (c) =>
  c.json(await services(c).db.select<Chat>("chats", {
    select: "id,title,updated_at", order: "updated_at.desc", limit: 50,
  })));

app.get("/chats/:id", async (c) => {
  const { db, gate } = services(c);
  const chat = `eq.${id(c)}`;
  // 답보다 먼저 읽어야, 그사이 끝난 차례를 끊긴 것으로 잘못 보지 않는다.
  const [turn] = await db.select<{ turn_until: string }>("chats", { select: "turn_until", id: chat });
  const [messages, approvals] = await Promise.all([
    db.select<Message>("messages", {
      select: "id,role,content,meta,created_at", chat_id: chat, order: "id.desc", limit: 100,
    }),
    db.select<Approval>("approvals", {
      select: "id,chat_id,tool,preview,status,error,expires_at", chat_id: chat, order: "created_at.desc", limit: 100,
    }),
  ]);
  const working = !!turn && Date.parse(turn.turn_until) > Date.now();
  return c.json({ working, messages: messages.reverse().map((m) => (m.role === "assistant" ? { ...m, content: withoutTag(m.content) } : m)), approvals: await gate.closeStuck(approvals) });
});

app.post("/chat", async (c) => {
  const input = await body(c, z.object({
    chatId: z.uuid().optional(), text: z.string().trim().min(1).max(8000).optional(),
    requestId: z.uuid().optional(),
  }));
  return converse(c, input);
});

/** 말을 받아 답이 나오는 대로 흘려보낸다. first는 맨 먼저 보낼 소식이다. */
async function converse(
  c: Context<App>, input: { chatId?: string; text?: string; requestId?: string; spoken?: boolean }, first?: ChatEvent,
) {
  const deps = services(c);
  const turn = await openTurn(deps.db, input);

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // 화면이 닫혀 쓰기가 실패해도 작업은 끝까지 간다.
  const emit = (event: ChatEvent) => void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => undefined);
  if (first) emit(first);
  emit({ t: "chat", id: turn.chatId });
  c.executionCtx.waitUntil(
    (turn.lease ? answer(deps, turn, emit, input.spoken) : Promise.resolve()).catch((error) => console.error(error)).finally(() => writer.close().catch(() => undefined)),
  );
  return c.body(readable, 200, { "content-type": "application/x-ndjson; charset=utf-8" });
}

// 화면도 1분에 15번까지만 보내지만, 화면을 거치지 않은 요청도 여기서 막는다.
app.use("/voice/*", async (c, next) => {
  const { success } = await c.env.VOICE_LIMIT.limit({ key: c.get("session").userId });
  if (!success) throw new UserError("음성을 너무 많이 썼습니다. 잠시 후 다시 해 주세요.", 429);
  await next();
});

const Sound = z.strictObject({
  heard: z.boolean(), ms: z.number().int(), letters: z.number().int(), ready: z.boolean(), voices: z.number().int(),
  greeting: z.boolean().optional(), again: z.boolean().optional(), quit: z.enum(["tap", "left"]).optional(), butler: z.enum(["off", "getting", "starting", "on"]).optional(),
  mic: z.enum(["live", "muted", "off"]).optional(),
  // quit은 다 읽기 전에 그만 읽기나 닫기를 눌렀는지(tap), 화면을 떠났는지(left)
  /** 말이 끝났다고 본 때부터 글로 바뀔 때, 답이 올 때, 저장된 답이 올 때, 첫소리가 날 때까지 */
  wrote: z.number().int().optional(), said: z.number().int().optional(), saved: z.number().int().optional(), first: z.number().int().optional(),
  session: z.enum(["auto", "playback", "transient", "transient-solo", "ambient", "play-and-record", "none"]), app: z.boolean(), build: z.string().regex(/^[\w.-]{1,40}$/),
});
// 소리가 나지 않는 기기를 찾으려고, 말하려던 것이 실제로 읽혔는지만 기록에 남긴다.
app.post("/sound", async (c) => {
  const report = Sound.safeParse(await c.req.json().catch(() => null));
  if (!report.success) throw new UserError("입력한 내용을 확인해 주세요.");
  console.log("sound", JSON.stringify(report.data), /OS (\d+[_.]\d+)/.exec(c.req.header("user-agent") ?? "")?.[1] ?? "");
  return c.json({ ok: true });
});

const ButlerReport = z.strictObject({ result: z.enum(["on", "slow", "failed", "crashed"]), ms: z.number().int().optional(), gpu: z.boolean().optional(), why: z.string().max(200).optional(), build: z.string().regex(/^[\w.-]{1,40}$/).optional() });
// 집사 목소리가 어느 기기에서 왜 켜지지 않는지 찾으려고 남긴다.
app.post("/butler", async (c) => {
  const report = ButlerReport.safeParse(await c.req.json().catch(() => null));
  if (!report.success) throw new UserError("입력한 내용을 확인해 주세요.");
  console.log("butler", JSON.stringify(report.data), /OS (\d+[_.]\d+)/.exec(c.req.header("user-agent") ?? "")?.[1] ?? "");
  return c.json({ ok: true });
});

// Safari가 조각으로 받지 못하는 목소리 파일을 대신 조각내 준다. 정해 둔 파일만 되고, 저장하지 않고 흘려보낸다.
app.get("/butler/:kind{full|light}/:part/:piece{[0-9]+}", async (c) => {
  const parts = c.req.param("kind") === "light" ? LIGHT_PARTS : PARTS;
  const source = Object.hasOwn(parts, c.req.param("part")) ? parts[c.req.param("part") as Part] : undefined;
  const piece = Number(c.req.param("piece"));
  if (!source || piece >= count(source)) throw new UserError("찾을 수 없습니다.", 404);
  const { from, to } = rangeOf(source, piece);
  const get = (url: string) => fetch(url, { headers: source.split ? {} : { range: `bytes=${from}-${to}` }, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  let response = await get(source.split ? `${source.url}.${piece}` : source.url);
  // 넘겨주는 곳에도 조각을 청한다는 말을 그대로 전한다.
  for (let hop = 0; hop < 3 && response.status >= 300 && response.status < 400; hop++) {
    const next = new URL(response.headers.get("location") ?? "", source.url);
    if (next.protocol !== "https:" || !/(^|\.)(huggingface\.co|hf\.co)$/.test(next.hostname)) break;
    response = await get(next.href);
  }
  if (response.status !== (source.split ? 200 : 206)) {
    console.warn("butler file", c.req.param("part"), piece, response.status);
    await response.body?.cancel();
    throw new UserError("목소리 파일을 받지 못했습니다.", response.status === 429 ? 429 : 502);
  }
  return c.body(response.body!, 200, { "content-type": "application/octet-stream", "content-length": String(to - from + 1) });
});

// 대답을 읽는 중에 불렀는지만 알려 준다. 제 목소리가 섞여 들리므로 들은 말로는 아무 일도 하지 않는다.
app.post("/voice/break", async (c) => c.json({ called: calls(await transcribe(services(c).keys, c.req.raw, { ai: c.env.AI, strict: true, calling: true })) }));

// 화면을 열어 두고 듣는 동안. 부르지 않은 말은 글로 돌려주지도, 남기지도 않는다.
// 시킨 말이면 화면에 돌려보냈다가 다시 받지 않고 바로 답하기 시작한다.
app.post("/voice/:mode{call|awake}", async (c) => {
  const input = z.object({ chatId: z.uuid().optional(), requestId: z.uuid().optional(), doubt: z.literal("1").optional() }).safeParse(c.req.query());
  if (!input.success) throw new UserError("입력한 내용을 확인해 주세요.");
  const awake = c.req.param("mode") === "awake";
  const heard = answerCall(await transcribe(services(c).keys, c.req.raw, { ai: c.env.AI, calling: !awake, doubt: !awake && !!input.data.doubt }), awake);
  if (!heard.text || isDone(heard.text)) return c.json(heard);
  const { chatId, requestId } = input.data;
  return converse(c, { chatId, requestId, text: heard.text, spoken: true }, { t: "heard", ...heard });
});

app.post("/approvals/:id/approve", async (c) => {
  const { db, gate } = services(c);
  const approvalId = id(c);
  const work = (async () => {
    const { approval, summary, result } = await gate.approve(approvalId);
    const label = TOOLS.find((t) => t.name === approval.tool)?.label ?? approval.tool;
    // 승인해서 읽어 온 글도 남이 쓴 글이다. 다음 차례가 그렇게 다루도록 표시한다.
    const meta: MessageMeta = {
      ...(result?.outsideText ? { outside: true } : {}),
      ...(result?.personal ? { personal: true } : {}),
      ...(result?.sources ? { tools: [{ tool: approval.tool, label, ok: true, sources: result.sources }] } : {}),
    };
    const message = await db.insert<Message>("messages", { chat_id: approval.chat_id, role: "assistant", content: summary, meta });
    return { approval, message };
  })();
  // 누르자마자 앱을 닫아도 실행과 기록은 끝까지 간다.
  c.executionCtx.waitUntil(work.catch(() => undefined));
  return c.json(await work);
});

app.get("/approvals", async (c) =>
  c.json(await services(c).db.select<Approval>("approvals", {
    select: "id,chat_id,tool,preview,status,error,expires_at",
    status: "eq.pending", expires_at: `gt.${new Date().toISOString()}`, order: "created_at.desc", limit: 20,
  })));

app.post("/approvals/:id/cancel", async (c) => {
  const { db, gate } = services(c);
  const approval = await gate.cancel(id(c));
  const message = await db.insert<Message>("messages", {
    chat_id: approval.chat_id, role: "assistant", content: "취소했습니다. 아무것도 실행하지 않았습니다.",
  });
  return c.json({ approval, message });
});

app.get("/notes", async (c) =>
  c.json(await services(c).db.select<Note>("notes", { select: "id,content,tags,outside,created_at", order: "created_at.desc", limit: 200 })));

app.get("/memories", async (c) =>
  c.json(await services(c).db.select<Memory>("memories", {
    select: "id,kind,key,value", status: "eq.active", order: "updated_at.desc", limit: 200,
  })));

// 화면에서 본인이 직접 누르는 삭제다. AI가 쓰는 도구에는 이 기능이 없다.
app.delete("/memories/:id", async (c) => {
  await services(c).db.delete("memories", { id: `eq.${id(c)}` });
  return c.json({ ok: true });
});

const Provider = z.enum(["gemini", "groq", "openai", "tavily"]);

function providerParam(c: Context<App>) {
  const parsed = Provider.safeParse(c.req.param("provider"));
  if (!parsed.success) throw new UserError("없는 서비스입니다.", 404);
  return parsed.data;
}

app.get("/providers", async (c) => c.json(await services(c).keys.list()));

app.put("/providers/:provider/key", async (c) => {
  const { key } = await body(c, z.object({ key: z.string().trim().min(10).max(500).regex(/^[\x21-\x7e]+$/) }));
  const { keys } = services(c);
  await keys.save(providerParam(c), key);
  return c.json(await keys.list());
});

app.put("/providers/:provider/model", async (c) => {
  const { model } = await body(c, z.object({ model: z.string().max(100) }));
  const { keys } = services(c);
  await keys.choose(providerParam(c), model);
  return c.json(await keys.list());
});

app.delete("/providers/:provider/key", async (c) => {
  const { keys } = services(c);
  await keys.remove(providerParam(c));
  return c.json(await keys.list());
});

app.get("/connections", async (c) => c.json(await services(c).connections.list()));

app.post("/connections/google/start", async (c) => {
  const { url, browser } = await services(c).connections.startGoogle(googleRedirect(c));
  setCookie(c, OAUTH_COOKIE, browser, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 600 });
  return c.json({ url });
});

app.put("/connections/github", async (c) => {
  const { token } = await body(c, z.object({ token: z.string().trim().min(10).max(500).regex(/^[\x21-\x7e]+$/) }));
  const { connections } = services(c);
  await connections.saveGithub(token);
  return c.json(await connections.list());
});

app.delete("/connections/:provider", async (c) => {
  const parsed = z.enum(["google", "github"]).safeParse(c.req.param("provider"));
  if (!parsed.success) throw new UserError("없는 서비스입니다.", 404);
  const { connections } = services(c);
  const revoked = await connections.remove(parsed.data);
  return c.json({ revoked, connections: await connections.list() });
});

app.get("/settings", async (c) => {
  const [row] = await services(c).db.select<Settings>("settings", { select: "switch_ai" });
  return c.json(row ?? DEFAULT_SETTINGS);
});

app.put("/settings", async (c) => {
  const settings = await body(c, z.object({ switch_ai: z.enum(["always", "public", "never"]) }));
  await services(c).db.insert("settings", { user_id: c.get("session").userId, ...settings }, "user_id");
  return c.json(settings);
});

const viewJob = (job: Job): JobView => ({ ...job, detail: `${LABELS[job.kind]}\n${job.kind === "mail" ? mailText(job.detail) : job.detail}`, when: scheduleText(job) });
const listAllJobs = async (db: Db) => (await db.select<Job>("jobs", {
  select: "id,kind,title,detail,every_minutes,at_time,weekdays,run_date,enabled,next_run_at,last_run_at,last_status,last_error,chat_id",
  order: "created_at.desc", limit: 100,
})).map(viewJob);

// 첫 화면에 보여 줄 오늘 일정. AI를 거치지 않고, 저장하지도 않는다.
app.get("/events/today", async (c) => {
  const { connections } = services(c);
  const google = (await connections.list()).find((s) => s.id === "google");
  c.header("cache-control", "no-store");
  return c.json(google?.account ? await eventsToday((provider) => connections.access(provider)) : []);
});

app.get("/jobs", async (c) => c.json(await listAllJobs(services(c).db)));

// 화면에서 본인이 직접 누르는 켜기, 끄기, 지금 하기다.
app.put("/jobs/:id", async (c) => {
  const { action } = await body(c, z.object({ action: z.enum(["on", "off", "now"]) }));
  const { db } = services(c);
  const jobs = await listAllJobs(db);
  const job = jobs.find((j) => j.id === id(c));
  if (!job) throw new UserError("그 자동 작업을 찾을 수 없습니다.", 404);
  if (action === "off") await db.update("jobs", { id: `eq.${job.id}` }, { enabled: false });
  else {
    if (!job.enabled) checkRoom(jobs, job);
    const next = action === "now" ? Date.now() : nextRun(job, Date.now());
    if (!next) throw new UserError("이미 지난 때입니다. 새로 만들어 주세요.");
    await db.update("jobs", { id: `eq.${job.id}` }, { enabled: true, next_run_at: new Date(next).toISOString() });
  }
  return c.json(await listAllJobs(db));
});

app.delete("/jobs/:id", async (c) => {
  const { db } = services(c);
  await db.delete("jobs", { id: `eq.${id(c)}` });
  return c.json(await listAllJobs(db));
});

const JOB_LABELS: Record<string, string> = {
  job_remind: "예약 알림", job_brief: "예약 정리", job_watch: "변동 확인", job_mail: "새 메일 확인", job_github: "GitHub 변동 확인",
};

app.get("/runs", async (c) => {
  const { db } = services(c);
  const [rows, jobs, cards] = await Promise.all([
    db.select<RunRow>("runs", { select: "id,tool,status,input,output,error,approval_id,chat_id,started_at", order: "started_at.desc", limit: 100 }),
    db.select<Job>("jobs", { select: "id,last_status,enabled,run_date", limit: 100 }),
    redoable(Db.asServer(c.env), c.get("session").userId),
  ]);
  const offered = new Set<string>();
  return c.json(rows.map((r): Run => {
    let again = retryOf(r, jobs, cards);
    // 같은 작업이 여러 번 실패했으면 가장 최근 것에서만 다시 한다.
    if (again === "job") again = offered.has(r.input.job!) ? null : "job";
    if (again === "job") offered.add(r.input.job!);
    return {
      id: r.id, label: JOB_LABELS[r.tool] ?? TOOLS.find((t) => t.name === r.tool)?.label ?? r.tool, status: r.status,
      summary: r.error ?? r.output?.summary ?? "", approved: !!r.approval_id, started_at: r.started_at, chat_id: r.chat_id, retry: again,
    };
  }));
});

app.post("/runs/:id/retry", async (c) => {
  const { db, gate } = services(c);
  return c.json(await retry({ db, gate, server: Db.asServer(c.env), userId: c.get("session").userId }, id(c)));
});

const listAllTodos = async (db: Db) => {
  const [open, done] = await Promise.all([
    openTodos(db), db.select<Todo>("todos", { done_at: "not.is.null", order: "done_at.desc", limit: 30 }),
  ]);
  return [...open, ...done].map(({ id, title, due_on, due_at, done_at, outside }): Todo => ({ id, title, due_on, due_at, done_at, outside }));
};

app.get("/todos", async (c) => c.json(await listAllTodos(services(c).db)));

app.post("/todos", async (c) => {
  const { title, due_on } = await body(c, z.object({ title: z.string().trim().min(1).max(300), due_on: z.iso.date().nullable() }));
  const { db } = services(c);
  await addTodos(db, [{ title, due_on }]);
  return c.json(await listAllTodos(db));
});

app.put("/todos/:id", async (c) => {
  const { done } = await body(c, z.object({ done: z.boolean() }));
  const { db } = services(c);
  await db.update("todos", { id: `eq.${id(c)}` }, { done_at: done ? new Date().toISOString() : null });
  return c.json(await listAllTodos(db));
});

app.delete("/todos/:id", async (c) => {
  const { db } = services(c);
  await db.delete("todos", { id: `eq.${id(c)}` });
  return c.json(await listAllTodos(db));
});

app.get("/push", async (c) => c.json({ key: await services(c).push.publicKey() }));

const Endpoint = z.object({ endpoint: z.string().max(1000) });

app.post("/push", async (c) => {
  const { endpoint } = await body(c, Endpoint);
  const { push } = services(c);
  await push.subscribe(endpoint, new URL(c.req.url).origin);
  const { reached } = await push.alert("알림을 켰습니다", "앞으로 이렇게 알려 드립니다.", null);
  if (!reached) throw new UserError("시험 알림을 보내지 못했습니다. 잠시 후 다시 해 주세요.", 502);
  return c.json({ ok: true });
});

app.delete("/push", async (c) => {
  await services(c).push.unsubscribe((await body(c, Endpoint)).endpoint);
  return c.json({ ok: true });
});

// 신호를 받은 기기가 보여 줄 내용을 가져가고, 화면에 띄운 뒤에 알려 온다.
app.post("/alerts/waiting", async (c) => c.json(await services(c).push.waiting((await body(c, Endpoint)).endpoint)));

app.post("/alerts/shown", async (c) => {
  const { endpoint, id } = await body(c, Endpoint.extend({ id: z.number().int().positive() }));
  await services(c).push.shown(endpoint, id);
  return c.json({ ok: true });
});

app.notFound((c) => c.json({ error: "없는 주소입니다." }, 404));

export default {
  fetch: app.fetch,
  scheduled(_event: unknown, env: Env, ctx: { waitUntil(work: Promise<unknown>): void }) {
    if (!missingSettings(env).length) ctx.waitUntil(tick(env).catch((error) => console.error("tick", error)));
  },
};
