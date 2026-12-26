import type { Approval, ChatEvent, Message, MessageMeta, ToolTrace } from "../../shared/types";
import type { Db } from "../lib/db";
import { publicMessage, UserError } from "../lib/errors";
import { createLlm, type LlmMessage } from "../llm/client";
import type { KeyStore } from "../llm/keys";
import { recall } from "../memory/store";
import { TOOLS } from "../tools";
import type { Gate } from "./gate";
import { runTurn } from "./loop";
import { systemPrompt } from "./prompt";

const HISTORY_MESSAGES = 20;
const HISTORY_CHARS = 4000;

interface Deps {
  db: Db;
  keys: KeyStore;
  gate: Gate;
}

/** 사용자의 말을 저장하고 이어서 쓸 대화를 준비한다. text가 없으면 마지막 말을 다시 처리한다. */
export async function openTurn(db: Db, input: { chatId?: string; text?: string }): Promise<string> {
  if (!input.text) {
    if (!input.chatId) throw new UserError("보낼 내용이 없습니다.");
    const [last] = await db.select<Message>("messages", {
      select: "role,meta", chat_id: `eq.${input.chatId}`, order: "id.desc", limit: 1,
    });
    if (!last || (last.role === "assistant" && !last.meta.error)) throw new UserError("이미 답한 말입니다.", 409);
    return input.chatId;
  }
  let chatId = input.chatId;
  if (!chatId) {
    const title = input.text.split("\n")[0]!.slice(0, 60);
    chatId = (await db.insert<{ id: string }>("chats", { title })).id;
  }
  await db.insert("messages", { chat_id: chatId, role: "user", content: input.text });
  return chatId;
}

/**
 * 끊긴 시도에서 이미 실행된 일을 찾는다. 다시 시도할 때 메모가 두 번 저장되는 식의 반복을 막는다.
 * 읽기 도구는 다시 해도 되므로 알리지 않는다.
 */
async function alreadyDone(db: Db, chatId: string, since: string): Promise<string> {
  const runs = await db.select<{ tool: string; input: unknown }>("runs", {
    select: "tool,input", chat_id: `eq.${chatId}`, status: "eq.succeeded", started_at: `gt.${since}`,
    order: "started_at.asc", limit: 10,
  });
  const changes = runs.filter((r) => TOOLS.find((t) => t.name === r.tool)?.level !== "read");
  if (!changes.length) return "";
  return "\n\n직전 시도는 중간에 끊겼다. 아래 일은 이미 실행됐으니 되풀이하지 말고 나머지만 한다.\n"
    + changes.map((r) => `- ${r.tool} ${JSON.stringify(r.input).slice(0, 500)}`).join("\n");
}

export async function answer(
  deps: Deps, turn: { chatId: string; retry: boolean }, emit: (event: ChatEvent) => void,
): Promise<void> {
  const { db } = deps;
  const { chatId } = turn;
  let content = "";
  const meta: MessageMeta & { tools: ToolTrace[]; approvals: string[] } = { tools: [], approvals: [] };
  const taint = { outside: false };
  try {
    const recent = (await db.select<Message>("messages", {
      select: "id,role,content,meta,created_at", chat_id: `eq.${chatId}`, order: "id.desc", limit: HISTORY_MESSAGES,
    })).reverse();
    const lastUser = recent.findLast((m) => m.role === "user");
    if (!lastUser) throw new UserError("이 대화를 찾을 수 없습니다.", 404);
    const [target, memories, done] = await Promise.all([
      deps.keys.activeLlm(),
      recall(db, lastUser.content),
      turn.retry ? alreadyDone(db, chatId, lastUser.created_at) : "",
    ]);
    // 웹을 읽고 쓴 답이 이번에 읽을 대화에 남아 있으면 그 글도 밖에서 온 것으로 본다.
    taint.outside = recent.some((m) => m.meta.outside);
    const history: LlmMessage[] = recent
      .filter((m) => !m.meta.error && m.content)
      .map((m) => ({ role: m.role, content: m.content.slice(0, HISTORY_CHARS) }));

    content = await runTurn({
      llm: createLlm(target), gate: deps.gate, tools: TOOLS, chatId,
      messages: [{ role: "system", content: systemPrompt(memories) + done }, ...history],
      traces: meta.tools, approvals: meta.approvals, taint,
      onTool: (label) => emit({ t: "tool", label }),
      onApproval: (approval: Approval) => emit({ t: "approval", approval }),
    });
  } catch (error) {
    meta.error = publicMessage(error);
  }
  if (taint.outside) meta.outside = true;
  // 화면을 닫아도 답은 저장되고, 다시 열면 보인다.
  const message = await db.insert<Message>("messages", { chat_id: chatId, role: "assistant", content, meta });
  await db.update("chats", { id: `eq.${chatId}` }, { updated_at: new Date().toISOString() });
  emit({ t: "message", message });
}
