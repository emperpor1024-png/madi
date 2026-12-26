import type { Approval, ToolTrace } from "../../shared/types";
import type { Llm, LlmMessage, ToolSpec } from "../llm/client";
import { UserError } from "../lib/errors";
import type { Gate } from "./gate";
import type { Tool } from "./tool";

// Workers 무료 요금제는 요청 하나에 외부 호출을 50번까지 허용한다.
// 도구 하나가 최대 4번(기록 2번, 실행, 키 조회)을 쓰므로 여기서 상한을 둔다.
const MAX_STEPS = 5;
const MAX_TOOL_CALLS = 7;
const MAX_RESULT_CHARS = 12_000;

const UNSEEN = "사용자는 이 결과를 볼 수 없다. 물어본 내용을 답에 직접 적는다.";
/** 결과를 적지 않고 "표시했습니다"처럼 보여 준 척하는 짧은 답 */
const EMPTY_CLAIM = /^알겠습니다|(표시|제공|정리|나열|전달|안내|공유)(했|해 드렸|하였|드렸)|(보여|알려) ?드렸/;
const EMPTY_CLAIM_CHARS = 60;

interface Turn {
  llm: Llm;
  gate: Gate;
  tools: Tool[];
  specs: ToolSpec[];
  /** 처리 권한을 유지한다. 잃었으면 던진다. */
  keepLease(): Promise<void>;
  /** 지금 쓰는 AI에게 메일, 일정, GitHub 내용을 보여도 되는지 */
  personalAllowed(): boolean;
  /** 이 대화에 승인 카드가 나온 적이 있는지 */
  hasCards: boolean;
  chatId: string;
  messages: LlmMessage[];
  onTool(label: string): void;
  onApproval(approval: Approval): void;
  /** 중간에 실패해도 그때까지 한 일이 남도록, 부르는 쪽이 만든 목록에 적는다. */
  traces: ToolTrace[];
  approvals: string[];
  /** 남이 쓴 글이 지금 읽는 대화에 들어 있는지. 도구가 밖의 글을 가져오면 true가 된다. */
  taint: { outside: boolean; personal: boolean };
}

/** 모델이 답을 낼 때까지 도구를 고르고 실행하기를 되풀이한다. */
export async function runTurn(turn: Turn): Promise<string> {
  const messages = [...turn.messages];
  const { traces, approvals, taint } = turn;
  let calls = 0;
  let nudged = false;
  /** 이번 차례에 읽어 온 것이 있는지 */
  let read = false;

  for (let step = 0; ; step++) {
    const allowTools = step < MAX_STEPS && calls < MAX_TOOL_CALLS;
    let reply;
    try {
      reply = await turn.llm.chat(messages, turn.specs, allowTools);
    } catch (error) {
      // 카드는 이미 만들어졌다. 마무리 말을 못 받았다고 실패로 보이면 사용자가 같은 일을 또 시킨다.
      if (!approvals.length || !(error instanceof UserError)) throw error;
      return `카드에서 확인해 주세요. 남은 일이 있었다면 여기서 멈췄습니다. ${error.message}`;
    }
    if (!allowTools || !reply.tool_calls?.length) {
      // 도구를 부르지 않고 "카드에서 승인해 달라"고만 답하는 모델이 있다. 카드가 없는 대화라면 한 번 바로잡는다.
      if (allowTools && !nudged && !turn.hasCards && !approvals.length && /카드/.test(reply.content ?? "") && /승인|확인|버튼/.test(reply.content ?? "")) {
        nudged = true;
        messages.push(reply, { role: "user", content: "[앱의 알림] 도구를 부르지 않아 승인 카드가 없다. 부탁받은 일에 맞는 도구를 지금 부르거나, 도구가 필요 없으면 카드 이야기 없이 답한다." });
        continue;
      }
      const text = reply.content?.trim() ?? "";
      if (!nudged && read && text.length < EMPTY_CLAIM_CHARS && EMPTY_CLAIM.test(text)) {
        nudged = true;
        messages.push(reply, { role: "user", content: `[앱의 알림] ${UNSEEN} 위 도구 결과로 다시 답한다.` });
        continue;
      }
      return text || "답을 만들지 못했습니다. 다시 말씀해 주세요.";
    }
    messages.push(reply);

    for (const call of reply.tool_calls) {
      const tool = turn.tools.find((t) => t.name === call.function.name);
      const respond = (value: unknown) =>
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(value).slice(0, MAX_RESULT_CHARS) });

      if (++calls > MAX_TOOL_CALLS) {
        respond({ error: "이번 요청에서 쓸 수 있는 도구 횟수를 넘었습니다." });
        continue;
      }
      if (tool?.needs && !turn.personalAllowed()) {
        traces.push({ tool: tool.name, label: tool.label, ok: false });
        respond({ error: "고른 AI가 응답하지 않아 다른 AI가 대신 답하는 중이다. 메일, 일정, GitHub 내용은 이 AI에게 보내지 않는다. 잠시 후 다시 물어보거나 설정에서 바꾸라고 알린다." });
        continue;
      }
      await turn.keepLease();
      if (tool) turn.onTool(tool.label);

      const outcome = await turn.gate.request(call.function.name, call.function.arguments, {
        chatId: turn.chatId, sawOutsideText: taint.outside, sawPersonal: taint.personal,
      });
      const label = tool?.label ?? call.function.name;
      if (outcome.kind === "result") {
        taint.outside ||= outcome.result.outsideText;
        taint.personal ||= outcome.result.personal ?? false;
        traces.push({ tool: call.function.name, label, ok: true, sources: outcome.result.sources });
        if (tool?.level === "read") read = true;
        respond(tool?.level === "read" ? { note: UNSEEN, ...(outcome.result.data as object) } : outcome.result.data);
      } else if (outcome.kind === "approval") {
        approvals.push(outcome.approval.id);
        turn.onApproval(outcome.approval);
        respond({ status: "waiting_for_approval", note: "아직 실행되지 않았습니다. 사용자가 화면의 카드에서 승인해야 합니다." });
      } else {
        traces.push({ tool: call.function.name, label, ok: false });
        respond({ error: outcome.message });
      }
    }
  }
}
