import { useState } from "preact/hooks";
import { api } from "./api";
import { messageOf } from "./ui";

export function Login({ onDone }: { onDone(): void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const form = new FormData(event.currentTarget as HTMLFormElement);
    setBusy(true);
    setError("");
    try {
      await api.login(String(form.get("email")), String(form.get("password")));
      onDone();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <main class="login">
      <h1>마디</h1>
      <form onSubmit={submit}>
        <label>이메일<input name="email" type="email" autocomplete="username" required /></label>
        <label>비밀번호<input name="password" type="password" autocomplete="current-password" required /></label>
        {error && <p class="error" role="alert">{error}</p>}
        <button class="primary" disabled={busy}>{busy ? "로그인하는 중" : "로그인"}</button>
      </form>
    </main>
  );
}
