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
