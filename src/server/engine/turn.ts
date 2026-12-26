import type { Message } from "../../shared/types";
import type { Db } from "../lib/db";
import { UserError } from "../lib/errors";

/** 갱신을 건너뛴 시간(20초)과 가장 긴 외부 호출(AI 40초)을 더한 것보다 길어야 한다. */
const LEASE_MS = 80_000;
const RENEW_AFTER_MS = 20_000;

const inFuture = () => new Date(Date.now() + LEASE_MS).toISOString();

/** 한 대화의 처리 권한. DB의 조건부 UPDATE로 잡으므로 동시에 와도 하나만 얻는다. */
export class TurnLease {
  private renewedAt = Date.now();

  private constructor(private readonly db: Db, readonly chatId: string, private readonly turnId: string) {}

  static async start(db: Db, title: string): Promise<TurnLease> {
    const turnId = crypto.randomUUID();
    const chat = await db.insert<{ id: string }>("chats", { title, turn_id: turnId, turn_until: inFuture() });
    return new TurnLease(db, chat.id, turnId);
  }

  static async claim(db: Db, chatId: string): Promise<TurnLease | null> {
    const turnId = crypto.randomUUID();
    const [chat] = await db.update("chats",
      { id: `eq.${chatId}`, turn_until: `lt.${new Date().toISOString()}` },
      { turn_id: turnId, turn_until: inFuture() });
    return chat ? new TurnLease(db, chatId, turnId) : null;
  }

  /** 권한을 잃었으면 false. 그때는 다른 요청이 이어받은 것이므로 멈춰야 한다. */
  async renew(): Promise<boolean> {
    const rows = await this.db.update("chats", this.mine(), { turn_until: inFuture() });
    this.renewedAt = Date.now();
    return rows.length > 0;
  }

  /** 긴 작업 사이사이에 부른다. 최근에 갱신했으면 외부 호출을 아낀다. */
  async keep(): Promise<void> {
    if (Date.now() - this.renewedAt < RENEW_AFTER_MS) return;
    if (!(await this.renew())) throw new LostTurn();
  }

  async release(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.update("chats", this.mine(), { turn_id: null, turn_until: now, updated_at: now });
  }

  private mine() {
    return { id: `eq.${this.chatId}`, turn_id: `eq.${this.turnId}` };
  }
}

export class LostTurn extends Error {}

export type Opened =
  | { chatId: string; lease: TurnLease; retry: boolean }
  /** 이미 처리했거나 처리하고 있는 말. 화면은 대화를 불러오면 된다. */
  | { chatId: string; lease: null };

/** 사용자의 말을 저장하고 처리 권한을 잡는다. text가 없으면 마지막 말을 다시 처리한다. */
export async function openTurn(
  db: Db, input: { chatId?: string; text?: string; requestId?: string },
): Promise<Opened> {
  const sent = input.text && (await findSent(db, input.requestId));
  if (sent) return { chatId: sent, lease: null };

  const { chatId, text } = input;
  if (!chatId) {
    if (!text) throw new UserError("보낼 내용이 없습니다.");
    const lease = await TurnLease.start(db, text.split("\n")[0]!.slice(0, 60));
    try {
      await saveWords(db, lease, text, input.requestId);
    } catch (error) {
      // 같은 말이 동시에 두 번 오면 하나만 저장된다. 진 쪽은 빈 대화를 치우고 이긴 쪽을 알려 준다.
      await db.delete("chats", { id: `eq.${lease.chatId}` });
      const winner = await findSent(db, input.requestId);
      if (winner) return { chatId: winner, lease: null };
      throw error;
    }
    return { chatId: lease.chatId, lease, retry: false };
  }

  const lease = await TurnLease.claim(db, chatId);
  if (!lease) throw new UserError("앞의 말을 아직 처리하고 있습니다. 끝나면 다시 보내 주세요.", 409);
  if (text) {
    await saveWords(db, lease, text, input.requestId);
    return { chatId, lease, retry: false };
  }
  const [last] = await db.select<Message>("messages", {
    select: "role,meta", chat_id: `eq.${chatId}`, order: "id.desc", limit: 1,
  });
  if (!last || (last.role === "assistant" && !last.meta.error)) {
    await lease.release();
    throw new UserError("이미 답한 말입니다.", 409);
  }
  return { chatId, lease, retry: true };
}

async function findSent(db: Db, requestId?: string): Promise<string | undefined> {
  if (!requestId) return undefined;
  const [sent] = await db.select<{ chat_id: string }>("messages", { select: "chat_id", request_id: `eq.${requestId}` });
  return sent?.chat_id;
}

async function saveWords(db: Db, lease: TurnLease, content: string, requestId?: string) {
  try {
    await db.insert("messages", { chat_id: lease.chatId, role: "user", content, request_id: requestId ?? null });
  } catch (error) {
    await lease.release();
    throw error;
  }
}
