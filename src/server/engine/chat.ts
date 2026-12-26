import type { Approval, ChatEvent, Message, MessageMeta } from "../../shared/types";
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

export async function answer(deps: Deps, chatId: string, emit: (event: ChatEvent) => void): Promise<void> {
  const { db } = deps;
  let content = "";
  let meta: MessageMeta = {};
  try {
    const recent = (await db.select<Message>("messages", {
      select: "id,role,content,meta", chat_id: `eq.${chatId}`, order: "id.desc", limit: HISTORY_MESSAGES,
    })).reverse();
    const lastUser = recent.findLast((m) => m.role === "user");
    if (!lastUser) throw new UserError("이 대화를 찾을 수 없습니다.", 404);
    const [target, memories] = await Promise.all([deps.keys.activeLlm(), recall(db, lastUser.content)]);
    const history: LlmMessage[] = recent
      .filter((m) => !m.meta.error && m.content)
      .map((m) => ({ role: m.role, content: m.content.slice(0, HISTORY_CHARS) }));

    const result = await runTurn({
      llm: createLlm(target), gate: deps.gate, tools: TOOLS, chatId,
      messages: [{ role: "system", content: systemPrompt(memories) }, ...history],
      onTool: (label) => emit({ t: "tool", label }),
      onApproval: (approval: Approval) => emit({ t: "approval", approval }),
    });
    content = result.content;
    meta = { tools: result.traces, approvals: result.approvals };
  } catch (error) {
    meta = { error: publicMessage(error) };
  }
  // 화면을 닫아도 답은 저장되고, 다시 열면 보인다.
  const message = await db.insert<Message>("messages", { chat_id: chatId, role: "assistant", content, meta });
  await db.update("chats", { id: `eq.${chatId}` }, { updated_at: new Date().toISOString() });
  emit({ t: "message", message });
}
