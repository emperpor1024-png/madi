import type { Approval, ToolTrace } from "../../shared/types";
import type { Llm, LlmMessage, ToolSpec } from "../llm/client";
import { UserError } from "../lib/errors";
import { MORE_TOOLS } from "../tools";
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
  specs: ToolSpec[];
  /** 처음에 줄여 보낸 안내와 도구의 전체. 모델이 MORE_TOOLS를 부르면 이것으로 바꾼다. */
  whole?: { system: string; specs: ToolSpec[] };
  /** 처리 권한을 유지한다. 잃었으면 던진다. */
  keepLease(): Promise<void>;
  /** 지금 쓰는 AI에게 메일, 일정, GitHub 내용을 보여도 되는지 */
  personalAllowed(): boolean;
  /** 이 대화에 승인 카드가 나온 적이 있는지 */
  hasCards: boolean;
  /** 예약된 일이 혼자 돌 때는 아직 대화가 없을 수 있다. */
  chatId: string | null;
  /** 볼 사람이 없어 승인을 받을 수 없다. */
  unattended?: boolean;
  /** 말로 물어 짧게 답할 차례인지 */
  brief?: boolean;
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
  let { specs, whole } = turn;
  let calls = 0;
  let nudged = false;

  for (let step = 0; ; step++) {
    const allowTools = step < MAX_STEPS && calls < MAX_TOOL_CALLS;
    let reply;
    try {
      reply = await turn.llm.chat(messages, specs, allowTools);
    } catch (error) {
      // 카드는 이미 만들어졌다. 마무리 말을 못 받았다고 실패로 보이면 사용자가 같은 일을 또 시킨다.
      if (!approvals.length || !(error instanceof UserError)) throw error;
      return `카드에서 확인해 주세요. 남은 일이 있었다면 여기서 멈췄습니다. ${error.message}`;
    }
    if (!allowTools || !reply.tool_calls?.length) {
      const text = reply.content?.trim() ?? "";
      // 도구를 부르지 않고 "카드에서 승인해 달라"고만 답하는 모델이 있다. 한 번 바로잡는다.
      // 도구를 하나라도 불렀으면 건드리지 않는다. 읽어 온 커밋이나 메일 제목에 같은 말이 들어 있을 수 있다.
      if (allowTools && !nudged && !calls && !turn.hasCards && text.length < 100 && /카드/.test(text) && /승인|확인|버튼/.test(text)) {
        nudged = true;
        messages.push(reply, { role: "user", content: "[앱의 알림] 도구를 부르지 않아 승인 카드가 없다. 부탁받은 일에 맞는 도구를 지금 부르거나, 도구가 필요 없으면 카드 이야기 없이 답한다." });
        continue;
      }
      return text || "답을 만들지 못했습니다. 다시 말씀해 주세요.";
    }
    messages.push(reply);

    for (const call of reply.tool_calls) {
      const tool = turn.tools.find((t) => t.name === call.function.name);
      const respond = (value: unknown) =>
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(value).slice(0, MAX_RESULT_CHARS) });

      if (call.function.name === MORE_TOOLS && turn.whole) {
        if (whole) {
          messages[0] = { role: "system", content: whole.system };
          specs = whole.specs;
          whole = undefined;
        }
        respond({ ok: true, note: "이제 모든 도구를 쓸 수 있다. 맞는 것을 바로 부른다." });
        continue;
      }
      if (++calls > MAX_TOOL_CALLS) {
        respond({ error: "이번 요청에서 쓸 수 있는 도구 횟수를 넘었습니다." });
        continue;
      }
      if (tool?.needs && !turn.personalAllowed()) {
        traces.push({ tool: tool.name, label: tool.label, ok: false });
        respond({ error: "고른 AI가 응답하지 않아 다른 AI가 대신 답하는 중이다. 메일, 일정, GitHub 내용은 이 AI에게 보내지 않는다. 잠시 후 다시 물어보거나 설정에서 바꾸라고 알린다. 저장소 이름이나 번호는 알려 줘도 쓸 수 없으니 묻지 않는다." });
        continue;
      }
      await turn.keepLease();
      if (tool) turn.onTool(tool.label);

      const outcome = await turn.gate.request(call.function.name, call.function.arguments, {
        chatId: turn.chatId, sawOutsideText: taint.outside, sawPersonal: taint.personal, unattended: turn.unattended, brief: turn.brief,
        found: traces.filter((t) => t.tool === "web_search").flatMap((t) => t.sources ?? []),
      });
      const label = tool?.label ?? call.function.name;
      if (outcome.kind === "result") {
        taint.outside ||= outcome.result.outsideText;
        taint.personal ||= outcome.result.personal ?? false;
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
