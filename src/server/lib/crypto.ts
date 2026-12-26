import type { Env } from "./env";

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function importKey(masterKey: string): Promise<CryptoKey> {
  const raw = fromBase64(masterKey);
  if (raw.length !== 32) throw new Error("MASTER_KEY must be 32 bytes in base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** context(사용자와 제공자)가 다르면 풀리지 않으므로, 암호문을 다른 행으로 옮겨도 쓸 수 없다. */
export async function encrypt(masterKey: string, plain: string, context: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    await importKey(masterKey),
    encoder.encode(plain),
  );
  return { ciphertext: toBase64(new Uint8Array(data)), iv: toBase64(iv) };
}

export async function decrypt(
  masterKey: string,
  sealed: { ciphertext: string; iv: string },
  context: string,
): Promise<string> {
  const data = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(sealed.iv), additionalData: encoder.encode(context) },
    await importKey(masterKey),
    fromBase64(sealed.ciphertext),
  );
  return new TextDecoder().decode(data);
}

export interface Sealed {
  ciphertext: string;
  iv: string;
  key_version: number;
}

/** 지금 쓰는 암호화 키로 잠그고 몇 번째 키인지 함께 남긴다. */
export async function seal(env: Env, plain: string, context: string): Promise<Sealed> {
  const version = env.MASTER_KEY_2 ? 2 : 1;
  return { ...(await encrypt(masterKey(env, version), plain, context)), key_version: version };
}

export function unseal(env: Env, sealed: Sealed, context: string): Promise<string> {
  return decrypt(masterKey(env, sealed.key_version), sealed, context);
}

function masterKey(env: Env, version: number): string {
  const key = version === 1 ? env.MASTER_KEY : version === 2 ? env.MASTER_KEY_2 : undefined;
  if (!key) throw new Error(`master key ${version} is missing`);
  return key;
}

const toUrlSafe = (bytes: Uint8Array) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function randomToken(): string {
  return toUrlSafe(crypto.getRandomValues(new Uint8Array(32)));
}

/** base64url로 적은 SHA-256. PKCE의 S256과 같은 형식이다. */
export async function sha256(text: string): Promise<string> {
  return toUrlSafe(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}
