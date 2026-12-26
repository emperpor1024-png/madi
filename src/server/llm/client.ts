import { UserError } from "../lib/errors";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type LlmMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: object };
}

export interface Llm {
  chat(messages: LlmMessage[], tools: ToolSpec[], allowTools: boolean): Promise<LlmMessage & { role: "assistant" }>;
}

export function createLlm(target: { base: string; model: string; key: string }): Llm {
  return {
    async chat(messages, tools, allowTools) {
      const body = JSON.stringify({
        model: target.model, messages, tools, tool_choice: allowTools ? "auto" : "none",
      });
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(`${target.base}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(90_000),
        }).catch(() => null);

        if (response?.ok) {
          const data = (await response.json()) as { choices?: { message?: Record<string, unknown> }[] };
          const message = data.choices?.[0]?.message;
          if (!message) throw new UserError("AI가 빈 답을 보냈습니다. 다시 시도해 주세요.", 502);
          return keepReplayable(message);
        }

        const detail = response ? (await response.text()).slice(0, 500) : "network";
        // 모델이 도구 형식을 잘못 만들었거나 서버가 잠깐 밀린 경우만 한 번 더 해 본다.
        const transient = !response || response.status >= 500 || detail.includes("tool_use_failed");
        if (transient && attempt === 0) continue;
        console.error("llm", target.model, response?.status, detail);
        throw explain(response?.status);
      }
    },
  };
}

/** 다음 요청에 돌려보낼 부분만 남긴다. tool_calls에는 Gemini의 서명이 들어 있어 그대로 둔다. */
function keepReplayable(message: Record<string, unknown>): LlmMessage & { role: "assistant" } {
  const { content, tool_calls, extra_content } = message;
  return {
    role: "assistant",
    content: typeof content === "string" ? content : null,
    ...(Array.isArray(tool_calls) && tool_calls.length ? { tool_calls: tool_calls as ToolCall[] } : {}),
    ...(extra_content ? { extra_content } : {}),
  };
}

function explain(status?: number): UserError {
  if (status === 401 || status === 403) return new UserError("AI 서비스가 키를 거절했습니다. 설정에서 키를 확인해 주세요.", 502);
  if (status === 429) return new UserError("AI 사용 한도에 걸렸습니다. 잠시 기다리거나 설정에서 다른 AI로 바꿔 주세요.", 429);
  if (status === 404) return new UserError("이 모델을 쓸 수 없습니다. 설정에서 다른 모델을 골라 주세요.", 502);
  return new UserError("AI 서비스가 응답하지 않습니다. 잠시 후 다시 시도해 주세요.", 502);
}
