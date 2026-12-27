import type { Approval, ChatEvent, Message, MessageMeta, Settings, ToolTrace } from "../../shared/types";
import type { Connections } from "../connections/store";
import type { Db } from "../lib/db";
import { publicMessage, UserError } from "../lib/errors";
import { createLlm, type LlmMessage } from "../llm/client";
import type { KeyStore } from "../llm/keys";
import { recall } from "../memory/store";
import { specsFor, TOOLS } from "../tools";
import type { Gate } from "./gate";
import { runTurn } from "./loop";
import { systemPrompt, withClock, withoutTag } from "./prompt";
import { LostTurn, type TurnLease } from "./turn";

const HISTORY_MESSAGES = 20;
const HISTORY_CHARS = 4000;

interface Deps {
  db: Db;
  keys: KeyStore;
  gate: Gate;
  connections: Connections;
}

/**
 * 끊긴 시도에서 이미 실행된 일을 찾는다. 다시 시도할 때 메모가 두 번 저장되는 식의 반복을 막는다.
 * 읽기 도구는 다시 해도 되므로 알리지 않는다.
 */
async function alreadyDone(db: Db, chatId: string, since: string): Promise<string> {
  const runs = await db.select<{ tool: string; input: object; approval_id: string | null }>("runs", {
    select: "tool,input,approval_id", chat_id: `eq.${chatId}`, status: "eq.succeeded", started_at: `gt.${since}`,
    order: "started_at.asc", limit: 10,
  });
  const changes = runs.filter((r) => TOOLS.find((t) => t.name === r.tool)?.level !== "read");
  if (!changes.length) return "";
  return "\n\n직전 시도는 중간에 끊겼다. 아래 일은 이미 실행됐으니 되풀이하지 말고 나머지만 한다.\n"
    + changes.map((r) => `- ${r.tool} ${r.approval_id ? "(사용자가 승인해 실행됨)" : JSON.stringify(r.input).slice(0, 500)}`).join("\n");
}

export const DEFAULT_SETTINGS: Settings = { switch_ai: "public" };

export async function answer(
  deps: Deps, turn: { lease: TurnLease; retry: boolean }, emit: (event: ChatEvent) => void, spoken = false,
): Promise<void> {
  const { db } = deps;
  const { lease } = turn;
  const { chatId } = lease;
  let content = "";
  const meta: MessageMeta & { tools: ToolTrace[]; approvals: string[] } = { tools: [], approvals: [] };
  const taint = { outside: false, personal: false };
  try {
    const recent = (await db.select<Message>("messages", {
      select: "id,role,content,meta,created_at", chat_id: `eq.${chatId}`, order: "id.desc", limit: HISTORY_MESSAGES,
    })).reverse();
    const lastUser = recent.findLast((m) => m.role === "user");
    if (!lastUser) throw new UserError("이 대화를 찾을 수 없습니다.", 404);
    const [targets, memories, connections, done] = await Promise.all([
      deps.keys.llms(),
      recall(db, lastUser.content),
      deps.connections.list(),
      turn.retry ? alreadyDone(db, chatId, lastUser.created_at) : "",
    ]);
    const connected = connections.filter((c) => c.account && !c.expired).map((c) => c.id);
    // 웹을 읽고 쓴 답이 이번에 읽을 대화에 남아 있으면 그 글도 밖에서 온 것으로 본다.
    taint.outside = recent.some((m) => m.meta.outside);
    taint.personal = recent.some((m) => m.meta.personal);
    const history: LlmMessage[] = recent
      .filter((m) => !m.meta.error && m.content)
      .map((m) => ({ role: m.role, content: m === lastUser ? withClock(m.content.slice(0, HISTORY_CHARS), spoken) : withoutTag(m.content).slice(0, HISTORY_CHARS) }));

    let policy = DEFAULT_SETTINGS.switch_ai;
    const llm = createLlm(targets, {
      beforeRequest: () => lease.keep(),
      onWait: () => emit({ t: "tool", label: "AI 무료 한도 대기" }),
      // 멈췄을 때만 읽어 외부 호출을 아낀다.
      async maySwitch() {
        const [row] = await db.select<Settings>("settings", { select: "switch_ai" });
        policy = (row ?? DEFAULT_SETTINGS).switch_ai;
        return policy === "always" || (policy === "public" && !taint.personal);
      },
    }, { quick: spoken, attended: true });
    content = withoutTag(await runTurn({
      llm, gate: deps.gate, tools: TOOLS, specs: specsFor(connected), chatId, brief: spoken,
      keepLease: () => lease.keep(),
      hasCards: recent.some((m) => m.meta.approvals?.length),
      personalAllowed: () => llm.current() === targets[0] || policy === "always",
      messages: [{ role: "system", content: systemPrompt(memories, connected) + done }, ...history],
      traces: meta.tools, approvals: meta.approvals, taint,
      onTool: (label) => emit({ t: "tool", label }),
      onApproval: (approval: Approval) => emit({ t: "approval", approval }),
    }));
    if (llm.current().label !== targets[0]!.label) meta.answeredBy = llm.current().label;
  } catch (error) {
    if (error instanceof LostTurn) return;
    meta.error = publicMessage(error);
  }
  if (taint.outside) meta.outside = true;
  if (taint.personal) meta.personal = true;
  if (!(await lease.renew())) return;
  let message: Message;
  try {
    // 화면을 닫아도 답은 저장되고, 다시 열면 보인다. 사적인 대화라면 이때 DB가 실행 기록의 사본도 함께 지운다.
    message = await db.insert<Message>("messages", { chat_id: chatId, role: "assistant", content, meta });
  } finally {
    await lease.release();
  }
  emit({ t: "message", message });
}
