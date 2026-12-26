import { z } from "zod";
import type { Approval, ToolTrace } from "../../shared/types";
import type { Llm, LlmMessage, ToolSpec } from "../llm/client";
import type { Gate } from "./gate";
import type { Tool } from "./tool";

// Workers 무료 요금제는 요청 하나에 외부 호출을 50번까지 허용한다.
// 도구 하나가 최대 4번(기록 2번, 실행, 키 조회)을 쓰므로 여기서 상한을 둔다.
const MAX_STEPS = 5;
const MAX_TOOL_CALLS = 7;
const MAX_RESULT_CHARS = 12_000;

interface Turn {
  llm: Llm;
  gate: Gate;
  tools: Tool[];
  chatId: string;
  messages: LlmMessage[];
  onTool(label: string): void;
  onApproval(approval: Approval): void;
}

export interface TurnResult {
  content: string;
  traces: ToolTrace[];
  approvals: string[];
}

export function toolSpecs(tools: Tool[]): ToolSpec[] {
  return tools.map((tool) => {
    const { $schema: _, ...parameters } = z.toJSONSchema(tool.input, { io: "input" });
    return { type: "function", function: { name: tool.name, description: tool.description, parameters } };
  });
}

/** 모델이 답을 낼 때까지 도구를 고르고 실행하기를 되풀이한다. */
export async function runTurn(turn: Turn): Promise<TurnResult> {
  const messages = [...turn.messages];
  const specs = toolSpecs(turn.tools);
  const traces: ToolTrace[] = [];
  const approvals: string[] = [];
  let calls = 0;
  let sawOutsideText = false;

  for (let step = 0; ; step++) {
    const allowTools = step < MAX_STEPS && calls < MAX_TOOL_CALLS;
    const reply = await turn.llm.chat(messages, specs, allowTools);
    if (!allowTools || !reply.tool_calls?.length) {
      return { content: reply.content?.trim() || "답을 만들지 못했습니다. 다시 말씀해 주세요.", traces, approvals };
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
      if (tool?.blockedAfterOutsideText && sawOutsideText) {
        respond({ error: "웹에서 읽은 내용이 섞인 요청에서는 기억을 바꿀 수 없습니다. 사용자에게 따로 말해 달라고 하세요." });
        continue;
      }
      if (tool) turn.onTool(tool.label);

      const outcome = await turn.gate.request(call.function.name, call.function.arguments, turn.chatId);
      const label = tool?.label ?? call.function.name;
      if (outcome.kind === "result") {
        sawOutsideText ||= !!tool?.returnsOutsideText;
        traces.push({ tool: call.function.name, label, ok: true, sources: outcome.result.sources });
        respond(outcome.result.data);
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
