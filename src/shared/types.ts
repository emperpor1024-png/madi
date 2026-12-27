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
  /** 메일, 일정, GitHub을 읽고 쓴 답 */
  personal?: boolean;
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
  /** 웹이나 메일을 읽은 뒤에 적은 메모 */
  outside: boolean;
  created_at: string;
}

export interface Todo {
  id: string;
  title: string;
  /** 서울 날짜 YYYY-MM-DD */
  due_on: string | null;
  /** 서울 시각 HH:MM. 날짜가 있을 때만 있다. */
  due_at: string | null;
  done_at: string | null;
  /** 웹이나 메일을 읽은 뒤에 적은 할 일 */
  outside: boolean;
}

/** 첫 화면에 보여 줄 오늘 일정. 종일이면 start와 end가 날짜뿐이다. */
export interface TodayEvent {
  title: string;
  start: string;
  end: string;
  location?: string;
  link?: string;
}

export interface Memory {
  id: string;
  kind: "preference" | "value" | "task" | "done";
  key: string;
  value: string;
}

export interface Job {
  id: string;
  kind: "remind" | "brief" | "watch" | "mail" | "github";
  title: string;
  detail: string;
  every_minutes: number | null;
  at_time: string | null;
  /** 0 일요일 ~ 6 토요일. 비어 있으면 매일 */
  weekdays: number[];
  run_date: string | null;
  enabled: boolean;
  next_run_at: string;
  last_run_at: string | null;
  last_status: "running" | "changed" | "same" | "failed" | null;
  last_error: string | null;
  chat_id: string | null;
}

/** 화면에 보일 말까지 붙인 자동 작업 */
export type JobView = Job & { when: string };

export interface Run {
  id: string;
  label: string;
  status: "running" | "succeeded" | "failed" | "unknown";
  summary: string;
  approved: boolean;
  started_at: string;
  chat_id: string | null;
  /** job은 곧바로 다시 하고, card는 새 승인 카드를 만든다. */
  retry: "job" | "card" | null;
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

export type ConnectionId = "google" | "github";

export interface ConnectionState {
  id: ConnectionId;
  /** 서버에 필요한 값이 다 들어 있는지 */
  ready: boolean;
  account: string | null;
  expired: boolean;
  expiresAt: string | null;
  /** 동의 화면에서 빠진 권한 */
  missing: string[];
}

export interface Settings {
  /** 고른 AI가 멈췄을 때 다른 AI로 이을지. public은 메일, 일정, GitHub이 나온 대화를 뺀다. */
  switch_ai: "always" | "public" | "never";
}

/** 채팅 응답은 한 줄에 하나씩 오는 JSON 이벤트다. */
export type ChatEvent =
  | { t: "heard"; text: string; called: boolean }
  | { t: "chat"; id: string }
  | { t: "tool"; label: string }
  /** 말로 물은 것의 답. 저장이 끝나 message가 오기 전에 소리를 미리 만들 수 있게 먼저 보낸다. */
  | { t: "saying"; text: string }
  | { t: "approval"; approval: Approval }
  | { t: "message"; message: Message };

/** 비밀번호 대신 쓰는 기기들 */
export interface PasskeyState {
  /** Supabase에서 이 기능을 켰는지 */
  ready: boolean;
  /** 참이면 비밀번호로는 로그인할 수 없다. */
  only: boolean;
  devices: { id: string; name: string; created_at: string; proven: boolean }[];
}
