export type ApprovalStatus = "pending" | "approved" | "done" | "failed" | "cancelled" | "unknown";

export interface Preview {
  title: string;
  /** 승인하면 정확히 무엇이 일어나는지 보여 주는 항목들 */
  fields: { label: string; value: string }[];
  confirm: string;
}

export interface Approval {
  id: string;
  chat_id: string;
  tool: string;
  preview: Preview;
  status: ApprovalStatus;
  error: string | null;
  expires_at: string;
}

export interface Source {
  title: string;
  url: string;
}

export interface ToolTrace {
  tool: string;
  label: string;
  ok: boolean;
  sources?: Source[];
}

export interface MessageMeta {
  tools?: ToolTrace[];
  approvals?: string[];
  /** 남이 쓴 글(웹, 메일)을 읽고 쓴 답 */
  outside?: boolean;
  /** 고른 AI가 응답하지 않아 대신 답한 AI */
  answeredBy?: string;
  error?: string;
}

export interface Message {
  id: number;
  role: "user" | "assistant";
  content: string;
  meta: MessageMeta;
  created_at: string;
}

export interface Chat {
  id: string;
  title: string;
  updated_at: string;
}

export interface Note {
  id: string;
  content: string;
  tags: string[];
  created_at: string;
}

export interface Memory {
  id: string;
  kind: "preference" | "value" | "task" | "done";
  key: string;
  value: string;
}

export type ProviderId = "gemini" | "groq" | "openai" | "tavily";

export interface ProviderState {
  id: ProviderId;
  kind: "llm" | "search";
  label: string;
  keyUrl: string;
  models: string[];
  saved: boolean;
  active: boolean;
  model: string | null;
}

/** 채팅 응답은 한 줄에 하나씩 오는 JSON 이벤트다. */
export type ChatEvent =
  | { t: "chat"; id: string }
  | { t: "tool"; label: string }
  | { t: "approval"; approval: Approval }
  | { t: "message"; message: Message };
