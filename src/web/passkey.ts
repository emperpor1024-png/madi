import { api } from "./api";

export interface Challenge {
  challenge_id: string;
  options: Json;
}

export interface Answer {
  challenge_id: string;
  credential: Json;
}

// 서버와 주고받을 때는 base64url 글자, 브라우저에 넘길 때는 바이트다.
// 브라우저의 변환 함수는 조금 오래된 iPhone에 없어 직접 한다.
type Json = Record<string, any>;
interface Listed { id: string }

export const toBytes = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const toText = (buffer: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const listed = (items: Listed[] | undefined) => items?.map((item) => ({ ...item, type: "public-key" as const, id: toBytes(item.id) }));

export const canUsePasskey = "PublicKeyCredential" in window;
export const onIPhone = /iPhone/.test(navigator.userAgent);

/** 취소한 것과 이미 등록한 것은 브라우저가 이름으로만 알려 준다. */
async function ask(work: () => Promise<Credential | null>, failed: string): Promise<PublicKeyCredential> {
  try {
    const credential = await work();
    if (credential) return credential as PublicKeyCredential;
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "InvalidStateError") throw new Error("이미 등록한 기기입니다.");
    if (name !== "NotAllowedError" && name !== "AbortError") throw new Error("이 기기에서는 쓸 수 없습니다.");
  }
  throw new Error(failed);
}

const common = (credential: PublicKeyCredential) => ({
  id: credential.id,
  rawId: toText(credential.rawId),
  type: credential.type,
  clientExtensionResults: credential.getClientExtensionResults(),
  ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
});

/** 등록한 기기인지 확인하고 로그인한다. */
export async function signInWithPasskey() {
  const { challenge_id, options } = await api.startPasskeyLogin();
  const credential = await ask(() => navigator.credentials.get({
    publicKey: { ...options, challenge: toBytes(options.challenge), allowCredentials: listed(options.allowCredentials) },
  }), "취소했거나 아직 등록하지 않은 기기입니다. 처음이면 비밀번호로 로그인한 뒤 설정에서 등록해 주세요.");
  const response = credential.response as AuthenticatorAssertionResponse;
  await api.passkeyLogin({
    challenge_id,
    credential: {
      ...common(credential),
      response: {
        clientDataJSON: toText(response.clientDataJSON),
        authenticatorData: toText(response.authenticatorData),
        signature: toText(response.signature),
        ...(response.userHandle ? { userHandle: toText(response.userHandle) } : {}),
      },
    },
  });
}

export async function registerPasskey() {
  const { challenge_id, options } = await api.startPasskey();
  const credential = await ask(() => navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: listed(options.excludeCredentials),
    } as unknown as PublicKeyCredentialCreationOptions,
  }), "등록을 취소했습니다.");
  const response = credential.response as AuthenticatorAttestationResponse;
  return api.addPasskey({
    challenge_id,
    credential: {
      ...common(credential),
      response: {
        clientDataJSON: toText(response.clientDataJSON),
        attestationObject: toText(response.attestationObject),
        transports: response.getTransports?.() ?? [],
      },
    },
  });
}
