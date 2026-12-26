import { useEffect, useState } from "preact/hooks";
import { api } from "./api";
import { canUsePasskey, onIPhone, signInWithPasskey } from "./passkey";
import { useAction } from "./ui";

interface Link {
  access: string;
  refresh: string;
}

/** 메일의 로그인 링크는 토큰을 주소 뒤에 붙여 온다. 꺼내자마자 주소에서 지운다. 못 쓰는 링크면 빈 값이 온다. */
export function takeLink(): Link | null {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has("access_token") && !params.has("error_code")) return null;
  history.replaceState(null, "", "/#/settings");
  return { access: params.get("access_token") ?? "", refresh: params.get("refresh_token") ?? "" };
}

export function Login({ link, onDone }: { link: Link | null; onDone(): void }) {
  const { busy, error, setError, run } = useAction();
  const [typing, setTyping] = useState(!canUsePasskey);
  const enter = (work: () => Promise<unknown>) => run(async () => { await work(); onDone(); });

  useEffect(() => {
    if (link?.access) void enter(() => api.linkLogin(link.access, link.refresh));
    else if (link) setError("링크의 시간이 지났거나 이미 쓴 링크입니다. 새 링크를 받아 주세요.");
  }, []);

  return (
    <main class="login">
      <h1>마디</h1>
      {typing ? (
        <form onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget as HTMLFormElement);
          void enter(() => api.login(String(form.get("email")), String(form.get("password"))));
        }}>
          <label>이메일<input name="email" type="email" autocomplete="username" required /></label>
          <label>비밀번호<input name="password" type="password" autocomplete="current-password" required /></label>
          <button class="primary" disabled={busy}>{busy ? "로그인하는 중" : "로그인"}</button>
        </form>
      ) : (
        <button class="primary" disabled={busy} onClick={() => enter(signInWithPasskey)}>
          {busy ? "확인하는 중" : onIPhone ? "Face ID로 로그인" : "등록한 기기로 로그인"}
        </button>
      )}
      {error && <p class="error" role="alert">{error}</p>}
      {canUsePasskey && <button class="plain" disabled={busy} onClick={() => setTyping(!typing)}>{typing ? "등록한 기기로 로그인" : "비밀번호로 로그인"}</button>}
    </main>
  );
}
