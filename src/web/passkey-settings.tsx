import type { PasskeyState } from "../shared/types";
import { api } from "./api";
import { canUsePasskey, onIPhone, registerPasskey, signInWithPasskey } from "./passkey";
import { useAction, useLoad, when } from "./ui";

/** 비밀번호 대신 쓸 기기를 등록하고 지운다. */
export function Devices() {
  const { data, setData, error: loadError } = useLoad<PasskeyState>(api.passkeys);
  const { busy, error, run } = useAction();
  if (!data) return loadError ? <p class="error" role="alert">{loadError}</p> : null;
  const face = onIPhone ? "Face ID" : "이 기기";
  const waiting = data.devices.some((d) => !d.proven);

  const add = () => run(async () => setData(await registerPasskey()));
  const check = () => run(async () => { await signInWithPasskey(); setData(await api.passkeys()); });
  const remove = (id: string, name: string) => {
    const last = data.only && data.devices.filter((d) => d.proven && d.id !== id).length === 0;
    if (confirm(last ? `"${name}" 기기를 지우면 비밀번호로 다시 로그인할 수 있게 됩니다. 지울까요?` : `"${name}" 기기를 지울까요?`)) {
      void run(async () => setData(await api.removePasskey(id)));
    }
  };

  return (
    <section class="provider">
      <div class="head">
        <h3>{face}로 로그인</h3>
        <span class={data.only ? "on" : ""}>{data.only ? "비밀번호 막힘" : data.devices.length ? "확인 전" : "꺼짐"}</span>
        {data.ready && canUsePasskey && <button class="plain" disabled={busy} onClick={add}>등록하기</button>}
      </div>
      {data.devices.map((device) => (
        <div class="head" key={device.id}>
          <span>{device.name}, {when(device.created_at)} 등록{device.proven ? "" : ", 확인 전"}</span>
          <button class="plain" disabled={busy} onClick={() => remove(device.id, device.name)}>지우기</button>
        </div>
      ))}
      {waiting && canUsePasskey && <button class="primary" disabled={busy} onClick={check}>{face}로 확인하기</button>}
      <p class="hint">{!data.ready
        ? "Supabase의 Authentication > Passkeys에서 켜면 쓸 수 있습니다."
        : data.only
          ? "마디에는 등록한 기기로만 새로 로그인할 수 있습니다. 이미 로그인한 기기는 그대로입니다. iPhone에 등록한 것은 iCloud 키체인을 따라 같은 Apple 계정의 기기에서도 쓸 수 있습니다."
          : "등록한 뒤 한 번 확인하면 비밀번호 로그인이 막힙니다."}</p>
      {error && <p class="error" role="alert">{error}</p>}
    </section>
  );
}
