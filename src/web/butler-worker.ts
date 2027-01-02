import type * as Ort from "onnxruntime-web/webgpu";
import { idsOf, type Tongue } from "../shared/butler";
import { fileOf, load as read, remove, soundOf, store, trimmed, type File, type Source } from "../shared/butler-files";

/** 말 하나를 다듬는 횟수. 주인이 고른 샘플은 10번이다. 줄이면 빨라지고 거칠어진다. */
const STEPS = 8;
/** 대답의 첫마디는 빨리 나오는 것이 먼저라 덜 다듬는다. */
const FIRST_STEPS = 5;
/** 한마디에 이보다 오래 걸리는 기기는 다음 문장이 밀리지 않게 끝까지 덜 다듬는다. */
const BRISK_MS = 1_200;
/** 주인이 들어 보고 고른 빠르기 */
const SPEED = 1.07;

export type ToWorker =
  | { t: "load"; files: Record<File, Source>; cache: string; light: boolean }
  | { t: "make"; id: number; text: string; tongue: Tongue; first: boolean }
  | { t: "drop"; upTo: number };
export type FromWorker =
  | { t: "got"; bytes: number }
  | { t: "starting" }
  | { t: "ready"; ms: number; gpu: boolean }
  | { t: "made"; id: number; sound: Float32Array<ArrayBuffer>; rate: number }
  | { t: "failed"; id?: number; why: string };

interface Config { ae: { sample_rate: number; base_chunk_size: number }; ttl: { chunk_compress_factor: number; latent_dim: number } }
interface Table { dims: number[]; data: unknown[] }

const tell = (message: FromWorker, move: Transferable[] = []) => (self as unknown as Worker).postMessage(message, move);

const HELLO = "네, 말씀하십시오.";

/** 받은 파일을 읽을 수 없다. */
class Broken extends Error {
  constructor(readonly key: File, why: unknown) { super(`${key} ${why}`); }
}

/** 줄인 판은 그래픽 칩을 쓰지 않는 가벼운 것으로 돌린다. 더 빠르고 메모리도 덜 쓴다. */
let ort: typeof Ort;
let sessions: Ort.InferenceSession[] = [];
let engine: Awaited<ReturnType<typeof start>> | undefined;
let dropped = 0;
let rest = STEPS;
/** 하나씩 차례로 만든다. */
let line: Promise<unknown> = Promise.resolve();

self.onmessage = ({ data }: MessageEvent<ToWorker>) => {
  if (data.t === "drop") dropped = Math.max(dropped, data.upTo);
  else if (data.t === "load") line = line.then(() => load(data)).catch((e) => tell({ t: "failed", why: String(e) }));
  else line = line.then(() => make(data)).catch((e) => tell({ t: "failed", id: data.id, why: String(e) }));
};

async function load({ files, cache: name, light }: Extract<ToWorker, { t: "load" }>) {
  ort = light ? await import("onnxruntime-web/wasm") as unknown as typeof Ort : await import("onnxruntime-web/webgpu");
  const cache = await caches.open(name);
  // 확인값은 받을 때만 본다. 열 때마다 세면 그만큼 늦어지므로, 읽지 못하는 파일만 아래에서 지운다.
  for (const source of Object.values(files)) await store(cache, source, (bytes) => tell({ t: "got", bytes }));
  // 판이 바뀌면 예전 것은 새것을 다 받은 뒤에 지운다.
  for (const old of await cache.keys()) if (!Object.values(files).some(({ url }) => url === fileOf(old.url))) await cache.delete(old);
  tell({ t: "starting" });
  const file = (key: File) => read(cache, files[key]);
  // iPhone이 오래됐거나 막혀 있으면 그래픽 칩 없이 돌린다. 느리면 켜지 않는다.
  // 줄인 판은 메모리를 적게 쓰려는 것이라 그래픽 칩에 한 벌 더 올리지 않는다.
  let gpu = !light && !!await (navigator as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu?.requestAdapter().catch(() => null);
  // 처음 한 번은 준비하느라 느리다. 두 번째에 걸린 시간이 실제로 기다릴 시간에 가깝다.
  const warm = async () => { engine = await start(file, gpu); await engine(HELLO, "ko", () => false); return engine; };
  try {
    engine = await warm().catch((e) => {
      if (!gpu || e instanceof Broken) throw e;
      console.warn("butler", String(e));
      gpu = false;
      return warm();
    });
  } catch (e) {
    // 망가진 파일을 남겨 두면 다시 눌러도 계속 실패한다.
    if (e instanceof Broken) await remove(cache, files[e.key]);
    throw e;
  }
  const steps = light ? FIRST_STEPS : STEPS;
  const since = performance.now();
  await engine(HELLO, "ko", () => false, steps);
  const ms = Math.round(performance.now() - since);
  rest = (ms * STEPS) / steps > BRISK_MS ? FIRST_STEPS : STEPS;
  tell({ t: "ready", ms, gpu });
}

async function make({ id, text, tongue, first }: Extract<ToWorker, { t: "make" }>) {
  const stale = () => id <= dropped;
  const made = stale() ? undefined : await engine?.(text, tongue, stale, first ? FIRST_STEPS : rest);
  if (made) tell({ t: "made", id, ...made }, [made.sound.buffer]);
  else tell({ t: "failed", id, why: "dropped" });
}

async function start(file: (key: File) => Promise<Uint8Array<ArrayBuffer>>, gpu: boolean) {
  ort.env.logLevel = "error";
  ort.env.wasm.numThreads = 1;
  await Promise.all(sessions.splice(0).map((session) => session.release()));
  const json = async <T,>(key: File) => await new Response(await file(key)).json().catch((e) => { throw new Broken(key, e); }) as T;
  ort.env.wasm.wasmBinary ??= await new Response(new Blob([await file("wasm")]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer().catch((e) => { throw new Broken("wasm", e); });
  const config = await json<Config>("config");
  const letters = await json<number[]>("letters");
  const voice = await json<{ style_ttl: Table; style_dp: Table }>("voice");
  const table = ({ dims, data }: Table) => new ort.Tensor("float32", Float32Array.from((data as number[]).flat(Infinity) as number[]), dims);
  const styleText = table(voice.style_ttl);
  const styleDuration = table(voice.style_dp);
  // 여는 동안 원본이 겹쳐 메모리를 쓰지 않게 차례로 연다. 연 것은 넷 다 남는다.
  const open = async (key: File) => {
    const bytes = await file(key);
    const session = await ort.InferenceSession.create(bytes, { executionProviders: gpu ? ["webgpu", "wasm"] : ["wasm"] })
      .catch((e) => { throw /protobuf|parse/i.test(String(e)) ? new Broken(key, e) : e; });
    sessions.push(session);
    return session;
  };
  // 큰 것부터 열면 그때 쓰고 비운 자리를 작은 것들이 이어 쓴다(258MB에서 225MB로 줄었다).
  const vector = await open("vector");
  const vocoder = await open("sound");
  const textEncoder = await open("text");
  const duration = await open("duration");
  const run = async (session: Ort.InferenceSession, feeds: Record<string, Ort.Tensor>) => (await session.run(feeds))[session.outputNames[0]!]!;

  const rate = config.ae.sample_rate;
  const chunk = config.ae.base_chunk_size * config.ttl.chunk_compress_factor;
  const depth = config.ttl.latent_dim * config.ttl.chunk_compress_factor;

  return async (text: string, tongue: Tongue, stale: () => boolean, steps = STEPS) => {
    const ids = idsOf(text, tongue, letters);
    if (!ids) throw new Error("unknown letter");
    const text_ids = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);
    const text_mask = new ort.Tensor("float32", new Float32Array(ids.length).fill(1), [1, 1, ids.length]);
    const seconds = Number((await run(duration, { text_ids, style_dp: styleDuration, text_mask })).data[0]) / SPEED;
    const text_emb = await run(textEncoder, { text_ids, style_ttl: styleText, text_mask });
    const samples = Math.floor(seconds * rate);
    if (!(samples > 0)) throw new Error(`no length ${seconds}`);
    const length = Math.ceil(samples / chunk);
    const latent_mask = new ort.Tensor("float32", new Float32Array(length).fill(1), [1, 1, length]);
    let latent: Ort.Tensor = new ort.Tensor("float32", Float32Array.from({ length: depth * length }, normal), [1, depth, length]);
    for (let step = 0; step < steps; step++) {
      if (stale()) return;
      latent = await run(vector, {
        noisy_latent: latent, text_emb, style_ttl: styleText, text_mask, latent_mask,
        current_step: new ort.Tensor("float32", [step], [1]), total_step: new ort.Tensor("float32", [steps], [1]),
      });
    }
    if (stale()) return;
    const sound = (await run(vocoder, { latent })).data as Float32Array;
    return { sound: trimmed(soundOf(sound, samples), rate), rate };
  };
}

/** 평균 0, 표준편차 1인 난수 */
const normal = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
