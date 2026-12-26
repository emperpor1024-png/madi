import { UserError } from "./lib/errors";
import type { KeyStore } from "./llm/keys";
import { provider } from "./llm/providers";

const MAX_BYTES = 5_000_000;
/** 앞의 것부터 키가 있으면 쓴다. */
const HEARS = [["groq", "whisper-large-v3-turbo"], ["openai", "gpt-4o-mini-transcribe"]] as const;
/** 형식은 파일 이름의 끝으로 알아본다. */
const TYPES: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav" };

/** 녹음을 글로 바꾼다. 녹음은 어디에도 남기지 않는다. */
export async function transcribe(keys: KeyStore, request: Request): Promise<string> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const ending = TYPES[type];
  if (!ending) throw new UserError("이 브라우저의 녹음은 글로 바꿀 수 없습니다.");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) throw new UserError("녹음이 너무 깁니다. 짧게 나눠 말해 주세요.");
  const audio = await request.arrayBuffer();
  if (!audio.byteLength || audio.byteLength > MAX_BYTES) throw new UserError(audio.byteLength ? "녹음이 너무 깁니다. 짧게 나눠 말해 주세요." : "녹음된 것이 없습니다.");

  for (const [id, model] of HEARS) {
    const key = await keys.reveal(id);
    if (!key) continue;
    const form = new FormData();
    form.set("file", new File([audio], `voice.${ending}`, { type }));
    form.set("model", model);
    form.set("language", "ko");
    form.set("response_format", "json");
    const response = await fetch(`${provider(id)!.base}/audio/transcriptions`, {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (response?.ok) {
      const text = ((await response.json()) as { text?: string }).text?.trim();
      if (!text) throw new UserError("말을 알아듣지 못했습니다. 다시 말해 주세요.");
      return text.slice(0, 8000);
    }
    console.warn("voice", id, response?.status);
    if (response?.status === 429) throw new UserError("음성을 너무 많이 썼습니다. 잠시 후 다시 해 주세요.", 429);
    throw new UserError("말을 글로 바꾸지 못했습니다. 다시 해 주세요.", 502);
  }
  throw new UserError("음성은 Groq이나 OpenAI 키가 있어야 쓸 수 있습니다. 설정에서 넣어 주세요.");
}
