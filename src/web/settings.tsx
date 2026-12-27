import { useState } from "preact/hooks";
import type { ConnectionState, ProviderState, Settings } from "../shared/types";
import { api } from "./api";
import { HandsFreeSetting } from "./hands-free";
import { Devices } from "./passkey-settings";
import { Notifications } from "./push";
import { messageOf, Page, useAction, useLoad } from "./ui";

/** 필요한 권한이 골라진 채 열린다. 쓰기는 이슈와 댓글뿐이다. */
const GITHUB_TOKEN_URL = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
  name: "madi", description: "마디에서 읽기와 이슈 쓰기", expires_in: "366",
  contents: "read", issues: "write", pull_requests: "read",
})}`;

export function SettingsPage({ onSignedOut }: { onSignedOut(): void }) {
  const { data, setData, error } = useLoad<ProviderState[]>(api.providers);
  const { data: connections, setData: setConnections, error: connectionError } = useLoad<ConnectionState[]>(api.connections);
  const section = (kind: ProviderState["kind"]) => data?.filter((p) => p.kind === kind)
    .map((p) => <Provider key={p.id} provider={p} onChange={setData} />);
  // 구글 화면에서 돌아왔는데 연결되지 않았으면 이유가 주소에 담겨 온다.
  const [returned] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("error"));
  const google = connections?.find((c) => c.id === "google");
  const github = connections?.find((c) => c.id === "github");
  return (
    <Page title="설정" back="#/list">
      {(returned || error || connectionError) && <p class="error" role="alert">{returned || error || connectionError}</p>}
      <h2>연결</h2>
      {google && <Google state={google} onChange={setConnections} />}
      {github && <Github state={github} onChange={setConnections} />}
      <p class="hint">메일을 보내거나 일정과 GitHub에 쓰는 일은 카드에서 승인한 것만 합니다.</p>
      <details class="more-info">
        <summary>읽은 내용이 가는 곳</summary>
        <p>읽은 내용은 답을 만들 때 고른 AI로 보냅니다. Gemini 무료 키로 보낸 내용은 구글이 제품 개선에 쓰고 사람이 볼 수도 있습니다. 첫 화면의 오늘 일정은 AI로 보내지 않습니다.</p>
      </details>
      <h2>알림</h2>
      <Notifications />
      <h2>음성</h2>
      <HandsFreeSetting />
      <h2>AI 키</h2>
      {section("llm")}
      {(data?.filter((p) => p.kind === "llm" && p.saved).length ?? 0) > 1 && <SwitchAi />}
      <h2>검색 키</h2>
      {section("search")}
      <p class="hint">키는 암호화해 서버에만 저장합니다. 저장한 뒤에는 다시 볼 수 없습니다.</p>
      <h2>로그인</h2>
      <Devices />
      <LogoutOthers />
      <button class="plain" onClick={() => api.logout().finally(onSignedOut)}>로그아웃</button>
    </Page>
  );
}

function LogoutOthers() {
  const { busy, error, run } = useAction();
  const [done, setDone] = useState(false);
  return (
    <>
      <button class="plain" disabled={busy || done} onClick={() => run(async () => { await api.logoutOthers(); setDone(true); })}>
        {done ? "다른 기기를 모두 로그아웃했습니다" : "다른 기기 모두 로그아웃"}
      </button>
      <p class="hint">기기를 잃어버렸을 때 씁니다. 그 기기는 길어야 한 시간 안에 끊깁니다.</p>
      {error && <p class="error" role="alert">{error}</p>}
    </>
  );
}

function SwitchAi() {
  const { data, setData, error } = useLoad<Settings>(api.settings);
  const [failed, setFailed] = useState("");
  if (!data) return error ? <p class="error" role="alert">{error}</p> : null;

  async function change(next: Settings) {
    const before = data;
    setFailed("");
    setData(next);
    try {
      await api.saveSettings(next);
    } catch (e) {
      setData(before);
      setFailed(messageOf(e));
    }
  }

  return (
    <label class="choice">
      고른 AI가 멈추면
      <select value={data.switch_ai} onChange={(e) => void change({ switch_ai: e.currentTarget.value as Settings["switch_ai"] })}>
        <option value="public">다른 AI로 잇기 (메일, 일정, GitHub 제외)</option>
        <option value="always">항상 다른 AI로 잇기</option>
        <option value="never">다른 AI로 보내지 않기</option>
      </select>
      {failed && <p class="error" role="alert">{failed}</p>}
    </label>
  );
}

interface ConnectionProps {
  state: ConnectionState;
  onChange(list: ConnectionState[]): void;
}

const statusOf = ({ account, expired }: ConnectionState) => (!account ? "연결 안 됨" : expired ? "다시 연결 필요" : account);

function Google({ state, onChange }: ConnectionProps) {
  const { busy, error, setError, run } = useAction();
  const connect = () => run(async () => { location.assign((await api.startGoogle()).url); });
  const disconnect = () => run(async () => {
    const { revoked, connections } = await api.disconnect("google");
    onChange(connections);
    if (!revoked) setError("마디에서는 지웠지만 구글에는 알리지 못했습니다. 구글 계정의 연결된 앱에서도 지워 주세요.");
  });
  return (
    <section class="provider">
      <div class="head">
        <h3>Gmail, 캘린더</h3>
        <span class={state.account && !state.expired ? "on" : ""}>{statusOf(state)}</span>
        {state.account && <button class="plain" disabled={busy} onClick={disconnect}>끊기</button>}
        {state.ready && (!state.account || state.expired || state.missing.length > 0) && (
          <button class="plain" disabled={busy} onClick={connect}>{state.account ? "다시 연결" : "연결하기"}</button>
        )}
      </div>
      {!state.ready && <p class="hint">Cloudflare에 GOOGLE_CLIENT_ID와 GOOGLE_CLIENT_SECRET을 넣으면 연결할 수 있습니다.</p>}
      {state.missing.length > 0 && <p class="hint">{state.missing.join(", ")} 권한이 빠졌습니다. 다시 연결하면서 체크해 주세요.</p>}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}

function Github({ state, onChange }: ConnectionProps) {
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <section class="provider">
      <div class="head">
        <h3>GitHub</h3>
        <span class={state.account && !state.expired ? "on" : ""}>{statusOf(state)}</span>
        {state.account && !editing && (
          <button class="plain" disabled={busy} onClick={() => run(async () => onChange((await api.disconnect("github")).connections))}>끊기</button>
        )}
        <button class="plain" onClick={() => setEditing(!editing)}>{editing ? "닫기" : state.account ? "토큰 바꾸기" : "연결하기"}</button>
      </div>
      {state.expiresAt && !editing && (
        <p class="hint">토큰 만료일 {new Intl.DateTimeFormat("ko-KR", { dateStyle: "long" }).format(new Date(state.expiresAt))}</p>
      )}
      {editing && (
        <form onSubmit={(e) => {
          e.preventDefault();
          const token = String(new FormData(e.currentTarget as HTMLFormElement).get("token")).trim();
          void run(async () => {
            onChange(await api.saveGithub(token));
            setEditing(false);
          });
        }}>
          <label>GitHub 토큰<input name="token" type="password" autocomplete="off" required minLength={10} /></label>
          <p class="hint"><a href={GITHUB_TOKEN_URL} target="_blank" rel="noreferrer">토큰 만들기</a>를 열고 Repository access에서 쓸 저장소를 고릅니다. 이슈와 댓글을 쓰려면 Issues가 Read and write여야 합니다.</p>
          <div class="actions"><button class="primary" disabled={busy}>{busy ? "확인하는 중" : "연결"}</button></div>
        </form>
      )}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}

function Provider({ provider, onChange }: { provider: ProviderState; onChange(list: ProviderState[]): void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { id, label, saved, active, models, model, kind } = provider;

  async function act(work: () => Promise<ProviderState[]>) {
    setBusy(true);
    setError("");
    try {
      onChange(await work());
      setEditing(false);
    } catch (e) {
      setError(messageOf(e));
    }
    setBusy(false);
  }

  return (
    <section class="provider">
      <div class="head">
        <h3>{label}</h3>
        <span class={saved ? "on" : ""}>{active ? "사용 중" : saved ? "저장됨" : "키 없음"}</span>
        <button class="plain" onClick={() => setEditing(!editing)}>{editing ? "닫기" : saved ? "키 바꾸기" : "키 넣기"}</button>
      </div>
      {saved && kind === "llm" && !editing && (
        <div class="model">
          <select aria-label={`${label} 모델`} value={model ?? models[0]} disabled={busy}
            onChange={(e) => { const next = e.currentTarget.value; void act(() => api.chooseModel(id, next)); }}>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          {!active && <button class="plain" disabled={busy} onClick={() => act(() => api.chooseModel(id, model ?? models[0]!))}>이 AI 쓰기</button>}
        </div>
      )}
      {editing && (
        <form onSubmit={(e) => {
          e.preventDefault();
          const key = String(new FormData(e.currentTarget as HTMLFormElement).get("key")).trim();
          void act(() => api.saveKey(id, key));
        }}>
          <label>{label} 키<input name="key" type="password" autocomplete="off" required minLength={10} /></label>
          <p class="hint"><a href={provider.keyUrl} target="_blank" rel="noreferrer">키 발급 페이지 열기</a></p>
          <div class="actions">
            {saved && <button type="button" disabled={busy} onClick={() => act(() => api.removeKey(id))}>키 지우기</button>}
            <button class="primary" disabled={busy}>{busy ? "확인하는 중" : "저장"}</button>
          </div>
        </form>
      )}
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}
