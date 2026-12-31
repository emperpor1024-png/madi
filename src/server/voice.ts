import type { Env } from "./lib/env";
import { UserError } from "./lib/errors";
import type { KeyStore } from "./llm/keys";
import { provider } from "./llm/providers";

const NAME = "자비스";
const MAX_BYTES = 5_000_000;
/** 부르는지 듣는 토막은 짧다. 이보다 크면 부른 것이 아니다. */
const MAX_CALL_BYTES = 1_000_000;
/** 앞의 것부터 키가 있으면 쓴다. */
const HEARS = [["groq", "whisper-large-v3-turbo"], ["openai", "gpt-4o-mini-transcribe"]] as const;
/** 형식은 파일 이름의 끝으로 알아본다. */
const TYPES: Record<string, string> = { "audio/mp4": "m4a", "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav" };

/** 받아쓰기가 "자비스"를 적는 여러 모습 */
const CALL = /(?:(?:헤이|하이|저기|야)[\s,]*)?(?:[자쟈차저짜][비피][스쓰수즈시]|제이비스|jarvis|javis)(?:야|아|님|씨)?(?![가-힣a-z])[\s"'.,!?~]*/gi;

/** 이미 부른 뒤에 앞뒤에서 또 부른 이름 */
const AGAIN = new RegExp(`^(?:${CALL.source})+|(?<=[\\s.,!?])${CALL.source}$`, "gi");

/** 받아쓰기가 잡음을 듣고 지어내는 말. 시킨 것으로 보지 않는다. */
const NOISE = /^(시청해 ?주셔서 감사합니다|구독과 좋아요.*|.*뉴스 .{2,4}입니다|감사합니다)[.!\s]*$/;

/** 말끝에 불렀을 때, 그 앞이 시키거나 묻는 말인지 */
const ASKS = /(?:줘|줘요|주세요|줄래|줄래요|봐|봐요|해|하자|까|까요|어때|어때요|뭐야|뭐지|언제야|있어|있니|니|\?)[\s.,!?~]*$/;

/** 대답하는 중에 불렀는지. 스피커에서 나온 대답과 섞여 들려서 어디에 나왔는지는 보지 않는다. */
export const calls = (heard: string): boolean => heard.search(CALL) >= 0;

/** 부른 말을 떼어 낸다. 부르지 않았으면 들은 말을 돌려주지 않는다. */
export function answerCall(heard: string, awake: boolean): { text: string; called: boolean } {
  // 다른 말에 이어 불러도 알아듣는다. 문장 가운데 나온 것은 부른 것이 아니라 그 이야기를 하는 것이다.
  // 여러 번 부르면 처음 부른 뒤를 모두 시킨 것으로 본다. 마지막만 보면 앞서 시킨 말이 사라진다.
  const call = [...heard.matchAll(CALL)].find(({ 0: name, index }) =>
    !/[^\s"']/.test(heard.slice(0, index)) || /[.,!?~…]\s*$/.test(heard.slice(0, index)) || (/\s$/.test(heard.slice(0, index)) && index + name.length === heard.length));
  if (call && call.index + call[0].length === heard.length) {
    // "내일 일정 알려 줘, 자비스"처럼 말끝에 부르면 바로 앞 문장을 시킨 것이다. 혼잣말 뒤에 부른 것이면 부르기만 한 것이다.
    const before = heard.slice(0, call.index).trim().split(/(?<=[.!?…])\s+/).at(-1)!;
    return { text: ASKS.test(before) ? before.replace(/[\s,]+$/, "") : "", called: true };
  }
  return { text: call ? heard.slice(call.index + call[0].length).replace(AGAIN, "").trim() : awake && !NOISE.test(heard) ? heard : "", called: !!call };
}

interface Heard {
  text?: string;
  segments?: { text: string; no_speech_prob?: number; avg_logprob?: number }[];
}

/** 말소리가 아닌 듯한 데다 자신 없이 적은 토막은 버린다. 짧게 부른 말은 확신이 낮게 나오기도 해 둘 다일 때만 버린다. 잡음을 "자비스"로 적는 일을 막는다. */
function certain({ text, segments }: Heard, strict: boolean): string {
  const kept = segments?.filter((s) => (s.no_speech_prob ?? 0) < 0.6 || (!strict && (s.avg_logprob ?? 0) > -0.7)).map((s) => s.text).join("");
  return (kept ?? text ?? "").trim();
}

/**
 * 먼저 맡긴 쪽이 이만큼 기다려도 안 오면 다른 쪽에도 맡기고 먼저 온 것을 쓴다. Cloudflare는 가끔 2~9초씩 걸린다(2026-12-27 기록).
 * 부르는 말은 짧아 Groq이 0.3초쯤에 끝내므로 처음부터 함께 맡긴다. 대답을 읽는 중에는 제 목소리 때문에 자주 보내므로 조금 기다린다.
 */
const HEDGE_MS = { call: 0, break: 1_000, talk: 700 };
/** 듣기만 하는 때에 Groq에도 맡기는 횟수. 텔레비전 소리에 하루 100번을 다 쓰지 않게 한다. 서버가 새로 뜨면 다시 세므로 어림이다. */
const HEDGES = { call: { minute: 4, day: 40 }, break: { minute: 3, day: 20 }, doubt: { minute: 4, day: 20 } };
const hedged: Record<keyof typeof HEDGES, number[]> = { call: [], break: [], doubt: [] };

function mayHedge(kind: keyof typeof HEDGES, now = Date.now()): boolean {
  const past = (hedged[kind] = hedged[kind].filter((t) => t > now - 86_400_000));
  if (past.length >= HEDGES[kind].day || past.filter((t) => t > now - 60_000).length >= HEDGES[kind].minute) return false;
  past.push(now);
  return true;
}

interface Ways {
  ai: Env["AI"];
  /** 말소리가 아닌 듯한 것은 모두 버린다. */
  strict?: boolean;
  /** 불렀는지 가리려고 늘 듣는 것 */
  calling?: boolean;
  /** 방금 부르지 않았는데 나왔다. 불렀다고 들리면 다른 쪽에도 물어 둘 다 그렇게 들었을 때만 부른 것으로 본다. */
  doubt?: boolean;
}

/**
 * 녹음을 글로 바꾼다. 녹음은 어디에도 남기지 않는다.
 * Groq 무료는 하루 100번뿐이라, 말소리가 날 때마다 부르는지 가리는 데는 Cloudflare를 쓰고 Groq은 시키는 말에 아껴 둔다.
 * 한쪽이 안 되면 다른 쪽으로 해 본다. 마디 서버가 Cloudflare에서 돌아 녹음은 어차피 거기를 지난다. OpenAI는 Groq 키가 없을 때만 쓴다.
 */
export async function transcribe(keys: KeyStore, request: Request, { ai, strict = false, calling = false, doubt = false }: Ways): Promise<string> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const ending = TYPES[type];
  if (!ending) throw new UserError("이 브라우저의 녹음은 글로 바꿀 수 없습니다.");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) throw new UserError("녹음이 너무 깁니다. 짧게 나눠 말해 주세요.");
  const audio = await request.arrayBuffer();
  if (!audio.byteLength || audio.byteLength > MAX_BYTES) throw new UserError(audio.byteLength ? "녹음이 너무 깁니다. 짧게 나눠 말해 주세요." : "녹음된 것이 없습니다.");
  if (calling && audio.byteLength > MAX_CALL_BYTES) return "";

  if (doubt && ai) {
    const file = new File([audio], `voice.${ending}`, { type });
    const [first] = await firstHeard([() => byCloudflare(ai, audio)], 0, () => false);
    if (first && "heard" in first) {
      const text = certain(first.heard, strict).slice(0, 8000);
      if (!calls(text)) return text;
      // 이름을 미리 알려 주면 다른 말도 그 이름으로 적을 때가 있어, 확인할 때는 알려 주지 않는다.
      // 확인하지 못했으면 부르지 않은 것으로 본다. 1분이면 풀리고, 그 전에는 원치 않는 화면이 뜨는 쪽이 더 나쁘다.
      const second = mayHedge("doubt") ? await byKey(keys, file, "") : undefined;
      const agreed = !!second && "heard" in second && calls(certain(second.heard, strict));
      console.log("voice doubt", agreed);
      return agreed ? text : "";
    }
  }
  const ways: (() => Promise<Tried>)[] = [() => byKey(keys, new File([audio], `voice.${ending}`, { type })), ...(ai ? [() => byCloudflare(ai, audio)] : [])];
  const kind = !calling ? "talk" : strict ? "break" : "call";
  const results = await firstHeard(calling ? ways.reverse() : ways, HEDGE_MS[kind], () => kind === "talk" || mayHedge(kind));
  const heard = results.find((r) => r && "heard" in r);
  if (heard && "heard" in heard) return certain(heard.heard, strict).slice(0, 8000);
  // 한도에 걸린 것이 하나라도 있으면 그렇게 알린다. 기다리면 풀리기 때문이다.
  const statuses = results.flatMap((r) => (r && "status" in r ? [r.status] : []));
  const failed = statuses.includes(429) ? 429 : statuses.at(-1);
  if (failed === undefined) throw new UserError("음성은 Groq이나 OpenAI 키가 있어야 쓸 수 있습니다. 설정에서 넣어 주세요.");
  if (failed === 429) throw new UserError("음성 무료 한도에 걸렸습니다. 잠시 후 다시 해 주세요.", 429);
  throw new UserError("말을 글로 바꾸지 못했습니다. 다시 해 주세요.", 502);
}

/** 이보다 늦으면 답을 받아도 늦었으니 다른 쪽으로 해 본다. */
const CLOUDFLARE_TIMEOUT_MS = 6_000;

type Tried = { heard: Heard } | { status: number } | undefined;

/** 차례로 해 보되, 앞의 것이 늦으면 다음 것을 함께 시작한다. 하나라도 알아들으면 바로 끝난다. */
function firstHeard(ways: (() => Promise<Tried>)[], patience: number, mayOverlap: () => boolean): Promise<Tried[]> {
  return new Promise((resolve, reject) => {
    const results: Tried[] = [];
    let started = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      clearTimeout(timer);
      const way = ways[started++];
      if (!way) return;
      if (started < ways.length) {
        if (!patience && mayOverlap()) queueMicrotask(next);
        else if (patience) timer = setTimeout(() => { if (mayOverlap()) next(); }, patience);
      }
      way().then((result) => {
        results.push(result);
        if ((result && "heard" in result) || results.length === ways.length) { clearTimeout(timer); resolve(results); }
        else if (results.length === started) next();
      }, (error) => { clearTimeout(timer); reject(error); });
    };
    next();
  });
}

async function byKey(keys: KeyStore, file: File, prompt = NAME): Promise<Tried> {
  for (const [id, model] of HEARS) {
    const key = await keys.reveal(id);
    if (!key) continue;
    const form = new FormData();
    form.set("file", file);
    form.set("model", model);
    form.set("language", "ko");
    // 확신을 알려 주는 형식은 Whisper만 된다.
    form.set("response_format", id === "groq" ? "verbose_json" : "json");
    // 드문 이름을 알아듣게 미리 알려 준다. 시키는 말을 함께 적으면 잡음을 그 말로 적는 일이 있어 이름만 적는다.
    if (prompt) form.set("prompt", prompt);
    const since = Date.now();
    const response = await fetch(`${provider(id)!.base}/audio/transcriptions`, {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (response?.ok) {
      const heard = (await response.json()) as Heard;
      console.log("voice", id, Date.now() - since, "ms");
      return { heard };
    }
    // 응답 글에는 계정 번호 같은 것이 섞여 있어, 까닭을 아는 데 필요한 것만 남긴다.
    const why = (await response?.text().catch(() => "")) ?? "";
    console.warn("voice", id, response?.status, /"code":\s*"(\w+)"/.exec(why)?.[1], /\b(RPD|RPM|ASH|ASD)\b/.exec(why)?.[1]);
    return { status: response?.status ?? 502 };
  }
  return undefined;
}

async function byCloudflare(ai: NonNullable<Env["AI"]>, audio: ArrayBuffer): Promise<Tried> {
  const since = Date.now();
  try {
    // 말소리가 아닐 확률을 늘 0으로 알려 주므로, 말소리가 아닌 데는 미리 걸러 달라고 한다.
    const late = new Promise<never>((_, fail) => setTimeout(() => fail(new Error("late")), CLOUDFLARE_TIMEOUT_MS));
    const heard = await Promise.race([late, ai.run("@cf/openai/whisper-large-v3-turbo", { audio: base64(audio), language: "ko", initial_prompt: NAME, vad_filter: true })]);
    // 하루 무료 몫을 얼마나 쓰는지 보려고 수만 남긴다.
    const { transcription_info: info, usage } = heard as { transcription_info?: { duration?: number }; usage?: { neurons?: number } };
    console.log("voice cloudflare", info?.duration, "s", usage?.neurons, "neurons", Date.now() - since, "ms");
    return { heard: heard as Heard };
  } catch (error) {
    // 3036은 하루 무료 몫을 다 쓴 것이고 3040은 잠깐 붐비는 것이다. 둘 다 기다리면 풀린다.
    const code = /\b(\d{4}): /.exec(String(error))?.[1];
    console.warn("voice cloudflare", code ?? (error as Error)?.name);
    return { status: code === "3036" || code === "3040" || /free allocation/.test(String(error)) ? 429 : 502 };
  }
}

function base64(audio: ArrayBuffer): string {
  const bytes = new Uint8Array(audio);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
