import type {
  Approval, Chat, ChatEvent, ConnectionId, ConnectionState, JobView, Memory, Message, Note, PasskeyState, ProviderId, ProviderState, Run, Settings, Todo, TodayEvent,
} from "../shared/types";
import type { Answer, Challenge } from "./passkey";

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

let onSignedOut = () => {};
export function whenSignedOut(handler: () => void) {
  onSignedOut = handler;
}

async function request(method: string, path: string, body?: object | Blob, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body instanceof Blob ? { "content-type": body.type } : body ? { "content-type": "application/json" } : undefined,
    body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
    signal,
  }).catch(() => {
    throw new ApiError("연결되지 않았습니다. 인터넷 연결을 확인해 주세요.", 0);
  });
  if (response.ok) return response;
  const { error } = await response.json().catch(() => ({ error: "서버가 응답하지 않습니다." }));
  if (response.status === 401 && !path.startsWith("/login")) onSignedOut();
  throw new ApiError(error, response.status);
}

const json = async <T>(method: string, path: string, body?: object | Blob): Promise<T> =>
  (await request(method, path, body)).json();

export type Answering = (onEvent: (event: ChatEvent) => void) => Promise<void>;

async function* events(response: Response): AsyncGenerator<ChatEvent> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) yield JSON.parse(line);
  }
}

async function follow(stream: AsyncGenerator<ChatEvent>, onEvent: (event: ChatEvent) => void) {
  for (;;) {
    const { done, value } = await stream.next();
    if (done) return;
    onEvent(value);
  }
}

export const api = {
  login: (email: string, password: string) => json("POST", "/login", { email, password }),
  linkLogin: (access_token: string, refresh_token: string) => json("POST", "/login/link", { access_token, refresh_token }),
  startPasskeyLogin: () => json<Challenge>("POST", "/login/passkey/start"),
  passkeyLogin: (answer: Answer) => json("POST", "/login/passkey", answer),
  passkeys: () => json<PasskeyState>("GET", "/passkeys"),
  startPasskey: () => json<Challenge>("POST", "/passkeys/start"),
  addPasskey: (answer: Answer) => json<PasskeyState>("POST", "/passkeys", answer),
  removePasskey: (id: string) => json<PasskeyState>("DELETE", `/passkeys/${id}`),
  logout: () => json("POST", "/logout"),
  logoutOthers: () => json("POST", "/logout/others"),
  chats: () => json<Chat[]>("GET", "/chats"),
  chat: (id: string) => json<{ working: boolean; messages: Message[]; approvals: Approval[] }>("GET", `/chats/${id}`),
  notes: () => json<Note[]>("GET", "/notes"),
  pending: () => json<Approval[]>("GET", "/approvals"),
  memories: () => json<Memory[]>("GET", "/memories"),
  forget: (id: string) => json("DELETE", `/memories/${id}`),
  decide: (id: string, action: "approve" | "cancel") =>
    json<{ approval: Approval; message: Message }>("POST", `/approvals/${id}/${action}`),
  eventsToday: () => json<TodayEvent[]>("GET", "/events/today"),
  jobs: () => json<JobView[]>("GET", "/jobs"),
  setJob: (id: string, action: "on" | "off" | "now") => json<JobView[]>("PUT", `/jobs/${id}`, { action }),
  removeJob: (id: string) => json<JobView[]>("DELETE", `/jobs/${id}`),
  runs: () => json<Run[]>("GET", "/runs"),
  retryRun: (id: string) => json<{ chat: string | null }>("POST", `/runs/${id}/retry`),
  todos: () => json<Todo[]>("GET", "/todos"),
  addTodo: (title: string, due_on: string | null) => json<Todo[]>("POST", "/todos", { title, due_on }),
  finishTodo: (id: string, done: boolean) => json<Todo[]>("PUT", `/todos/${id}`, { done }),
  removeTodo: (id: string) => json<Todo[]>("DELETE", `/todos/${id}`),
  pushKey: () => json<{ key: string }>("GET", "/push"),
  pushOn: (endpoint: string) => json("POST", "/push", { endpoint }),
  pushOff: (endpoint: string) => json("DELETE", "/push", { endpoint }),
  providers: () => json<ProviderState[]>("GET", "/providers"),
  saveKey: (id: ProviderId, key: string) => json<ProviderState[]>("PUT", `/providers/${id}/key`, { key }),
  removeKey: (id: ProviderId) => json<ProviderState[]>("DELETE", `/providers/${id}/key`),
  chooseModel: (id: ProviderId, model: string) =>
    json<ProviderState[]>("PUT", `/providers/${id}/model`, { model }),
  connections: () => json<ConnectionState[]>("GET", "/connections"),
  startGoogle: () => json<{ url: string }>("POST", "/connections/google/start"),
  saveGithub: (token: string) => json<ConnectionState[]>("PUT", "/connections/github", { token }),
  disconnect: (id: ConnectionId) =>
    json<{ revoked: boolean; connections: ConnectionState[] }>("DELETE", `/connections/${id}`),
  settings: () => json<Settings>("GET", "/settings"),
  saveSettings: (settings: Settings) => json<Settings>("PUT", "/settings", settings),

  /** text가 없으면 마지막 말을 다시 처리한다. */
  async send(input: { chatId?: string; text?: string; requestId?: string }, onEvent: (event: ChatEvent) => void) {
    const response = await request("POST", "/chat", input);
    await follow(events(response), onEvent);
  },

  /** 소리가 났는지만 서버 기록에 남긴다. 무슨 말이었는지는 보내지 않는다. */
  sound(what: { heard: boolean; again: boolean; ms: number; letters: number; ready: boolean; voices: number; greeting: boolean; quit?: "tap" | "left"; butler: string; mic: string; wrote?: number; said?: number; saved?: number; first?: number }): void {
    const session = (navigator as { audioSession?: { type: string } }).audioSession?.type ?? "none";
    void request("POST", "/sound", { ...what, session, app: matchMedia("(display-mode: standalone)").matches, build: import.meta.url.split("/").pop()!.slice(0, 40) }).catch(() => undefined);
  },

  /** 집사 목소리가 이 기기에서 켜졌는지만 서버 기록에 남긴다. */
  butler(what: { result: "on" | "slow" | "failed" | "crashed"; ms?: number; gpu?: boolean; why?: string }): void {
    void request("POST", "/butler", { ...what, build: import.meta.url.split("/").pop()!.slice(0, 40) }).catch(() => undefined);
  },

  /** 대답을 읽는 중에 불렀는지 */
  calls: async (audio: Blob, signal: AbortSignal): Promise<boolean> => (await (await request("POST", "/voice/break", audio, signal)).json()).called,

  /** 들은 말. 시킨 말이면 서버가 이미 답하기 시작했으므로 answer로 나머지를 받는다. */
  async hear(audio: Blob, awake: boolean, chatId?: string, signal?: AbortSignal, { after, doubt }: { after?: string; doubt?: boolean } = {}): Promise<{ text: string; called: boolean; answer?: Answering }> {
    const query = new URLSearchParams({ requestId: crypto.randomUUID(), ...(chatId ? { chatId } : {}), ...(after ? { after } : {}), ...(doubt ? { doubt: "1" } : {}) });
    const response = await request("POST", `/voice/${awake ? "awake" : "call"}?${query}`, audio, signal);
    if (response.headers.get("content-type")?.startsWith("application/json")) return response.json();
    const stream = events(response);
    const { value } = await stream.next();
    if (value?.t !== "heard") throw new ApiError("연결이 끊겼습니다.", 0);
    return { text: value.text, called: value.called, answer: (onEvent) => follow(stream, onEvent) };
  },
};
