import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Approval, Chat, ChatEvent, Memory, Message, Note } from "../shared/types";
import { answer } from "./engine/chat";
import { Gate } from "./engine/gate";
import { openTurn } from "./engine/turn";
import { login, logout, requireSession } from "./lib/auth";
import { Db } from "./lib/db";
import { type App, missingSettings } from "./lib/env";
import { publicMessage, UserError } from "./lib/errors";
import { KeyStore } from "./llm/keys";
import { TOOLS } from "./tools";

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
  const gate = new Gate(TOOLS, server, { userId, db, secret: (provider) => keys.reveal(provider) });
  return { db, keys, gate };
}

app.post("/login", async (c) => {
  const { email, password } = await body(c, z.object({ email: z.email(), password: z.string().min(1).max(200) }));
  // 주소 기준으로만 센다. 계정 기준으로 세면 남이 일부러 틀려서 주인을 못 들어오게 할 수 있다.
  const { success } = await c.env.LOGIN_LIMIT.limit({ key: c.req.header("cf-connecting-ip") ?? "unknown" });
  if (!success) throw new UserError("시도가 너무 잦습니다. 1분 뒤에 다시 해 주세요.", 429);
  await login(c, email, password);
  return c.json({ ok: true });
});

app.post("/logout", async (c) => {
  await logout(c);
  return c.json({ ok: true });
});

// 이 아래의 모든 주소는 로그인해야 쓸 수 있다.
app.use(async (c, next) => {
  c.set("session", await requireSession(c));
  await next();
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
  return c.json({ working, messages: messages.reverse(), approvals: await gate.closeStuck(approvals) });
});

app.post("/chat", async (c) => {
  const input = await body(c, z.object({
    chatId: z.uuid().optional(), text: z.string().trim().min(1).max(8000).optional(),
    requestId: z.uuid().optional(),
  }));
  const deps = services(c);
  const turn = await openTurn(deps.db, input);

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // 화면이 닫혀 쓰기가 실패해도 작업은 끝까지 간다.
  const emit = (event: ChatEvent) => void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => undefined);
  emit({ t: "chat", id: turn.chatId });
  c.executionCtx.waitUntil(
    (turn.lease ? answer(deps, turn, emit) : Promise.resolve()).catch((error) => console.error(error)).finally(() => writer.close().catch(() => undefined)),
  );
  return c.body(readable, 200, { "content-type": "application/x-ndjson; charset=utf-8" });
});

app.post("/approvals/:id/approve", async (c) => {
  const { db, gate } = services(c);
  const approvalId = id(c);
  const work = (async () => {
    const { approval, summary } = await gate.approve(approvalId);
    const message = await db.insert<Message>("messages", { chat_id: approval.chat_id, role: "assistant", content: summary });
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
  c.json(await services(c).db.select<Note>("notes", { select: "id,content,tags,created_at", order: "created_at.desc", limit: 200 })));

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

app.notFound((c) => c.json({ error: "없는 주소입니다." }, 404));

export default app;
