import { useState } from "preact/hooks";
import { api } from "./api";
import { canUsePasskey, onIPhone, signInWithPasskey } from "./passkey";
import { useAction } from "./ui";

export function Login({ onDone }: { onDone(): void }) {
  const { busy, error, run } = useAction();
  const [typing, setTyping] = useState(!canUsePasskey);
  const enter = (work: () => Promise<unknown>) => run(async () => { await work(); onDone(); });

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
