import * as ort from "onnxruntime-web/webgpu";
import { idsOf, type Tongue } from "../shared/butler";

/** 말 하나를 다듬는 횟수. 주인이 고른 샘플은 10번이다. 줄이면 빨라지고 거칠어진다. */
const STEPS = 8;
/** 샘플(0.95)보다 "아주아주 살짝만 빠르게" */
const SPEED = 1;

export type ToWorker =
  | { t: "load"; urls: Record<File, string>; cache: string }
  | { t: "make"; id: number; text: string; tongue: Tongue }
  | { t: "drop"; upTo: number };
export type FromWorker =
  | { t: "got"; bytes: number }
  | { t: "starting" }
  | { t: "ready"; ms: number; gpu: boolean }
  | { t: "made"; id: number; sound: Float32Array<ArrayBuffer>; rate: number }
  | { t: "failed"; id?: number; why: string };

export type File = "wasm" | "config" | "letters" | "voice" | "duration" | "text" | "vector" | "sound";

interface Config { ae: { sample_rate: number; base_chunk_size: number }; ttl: { chunk_compress_factor: number; latent_dim: number } }
interface Table { dims: number[]; data: unknown[] }

const tell = (message: FromWorker, move: Transferable[] = []) => (self as unknown as Worker).postMessage(message, move);

let engine: Awaited<ReturnType<typeof start>> | undefined;
let dropped = 0;
/** 하나씩 차례로 만든다. */
let line: Promise<unknown> = Promise.resolve();

self.onmessage = ({ data }: MessageEvent<ToWorker>) => {
  if (data.t === "drop") dropped = Math.max(dropped, data.upTo);
  else if (data.t === "load") line = line.then(() => load(data)).catch((e) => tell({ t: "failed", why: String(e) }));
  else line = line.then(() => make(data)).catch((e) => tell({ t: "failed", id: data.id, why: String(e) }));
};

async function load({ urls, cache: name }: Extract<ToWorker, { t: "load" }>) {
  const cache = await caches.open(name);
  for (const url of Object.values(urls)) {
    if (await cache.match(url)) continue;
    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`${response.status} ${new URL(url).pathname}`);
    const counted = response.body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, out) { tell({ t: "got", bytes: chunk.length }); out.enqueue(chunk); },
    }));
    // 도중에 끊기면 저장되지 않으므로, 다음에 그 파일부터 다시 받는다.
    await cache.put(url, new Response(counted));
  }
  tell({ t: "starting" });
  const file = async (key: File) => (await cache.match(urls[key]))!;
  // iPhone이 오래됐거나 막혀 있으면 그래픽 칩 없이 돌린다. 느리면 켜지 않는다.
  const gpu = !!await (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter().catch(() => null);
  engine = await start(file, gpu);
  // 처음 한 번은 준비하느라 느리다. 두 번째에 걸린 시간이 실제로 기다릴 시간에 가깝다.
  await engine("네, 말씀하십시오.", "ko", () => false);
  const since = performance.now();
  await engine("네, 말씀하십시오.", "ko", () => false);
  tell({ t: "ready", ms: Math.round(performance.now() - since), gpu });
}

async function make({ id, text, tongue }: Extract<ToWorker, { t: "make" }>) {
  const made = id > dropped ? await engine?.(text, tongue, () => id <= dropped) : undefined;
  if (made) tell({ t: "made", id, ...made }, [made.sound.buffer]);
  else tell({ t: "failed", id, why: "dropped" });
}

async function start(file: (key: File) => Promise<Response>, gpu: boolean) {
  ort.env.logLevel = "error";
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = await new Response((await file("wasm")).body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  const config = await (await file("config")).json() as Config;
  const letters = await (await file("letters")).json() as number[];
  const voice = await (await file("voice")).json() as { style_ttl: Table; style_dp: Table };
  const table = ({ dims, data }: Table) => new ort.Tensor("float32", Float32Array.from((data as number[]).flat(Infinity) as number[]), dims);
  const styleText = table(voice.style_ttl);
  const styleDuration = table(voice.style_dp);
  // 메모리가 넘치지 않게 하나씩 연다.
  const open = async (key: File) => ort.InferenceSession.create(new Uint8Array(await (await file(key)).arrayBuffer()), { executionProviders: gpu ? ["webgpu", "wasm"] : ["wasm"] });
  const duration = await open("duration");
  const textEncoder = await open("text");
  const vector = await open("vector");
  const vocoder = await open("sound");
  const run = async (session: ort.InferenceSession, feeds: Record<string, ort.Tensor>) => (await session.run(feeds))[session.outputNames[0]!]!;

  const rate = config.ae.sample_rate;
  const chunk = config.ae.base_chunk_size * config.ttl.chunk_compress_factor;
  const depth = config.ttl.latent_dim * config.ttl.chunk_compress_factor;

  return async (text: string, tongue: Tongue, stale: () => boolean) => {
    const ids = idsOf(text, tongue, letters);
    const text_ids = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const text_mask = new ort.Tensor("float32", new Float32Array(ids.length).fill(1), [1, 1, ids.length]);
    const seconds = Number((await run(duration, { text_ids, style_dp: styleDuration, text_mask })).data[0]) / SPEED;
    const text_emb = await run(textEncoder, { text_ids, style_ttl: styleText, text_mask });
    const samples = Math.floor(seconds * rate);
    const length = Math.ceil(samples / chunk);
    const latent_mask = new ort.Tensor("float32", new Float32Array(length).fill(1), [1, 1, length]);
    let latent: ort.Tensor = new ort.Tensor("float32", Float32Array.from({ length: depth * length }, normal), [1, depth, length]);
    for (let step = 0; step < STEPS; step++) {
      if (stale()) return;
      latent = await run(vector, {
        noisy_latent: latent, text_emb, style_ttl: styleText, text_mask, latent_mask,
        current_step: new ort.Tensor("float32", [step], [1]), total_step: new ort.Tensor("float32", [STEPS], [1]),
      });
    }
    const sound = (await run(vocoder, { latent })).data as Float32Array;
    return { sound: Float32Array.from(sound.subarray(0, samples)), rate };
  };
}

/** 평균 0, 표준편차 1인 난수 */
const normal = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
