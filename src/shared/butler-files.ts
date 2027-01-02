import { sha256 } from "@noble/hashes/sha2.js";

/** 주인이 고른 샘플을 만든 판에 묶어 둔다. 판을 바꾸면 아래 크기와 확인값도 함께 바꿔야 받아진다. */
const MODEL = "https://huggingface.co/Supertone/supertonic-3/resolve/724fb5abbf5502583fb520898d45929e62f02c0b";

export type Part = "config" | "letters" | "voice" | "duration" | "text" | "vector" | "sound";
export type File = "wasm" | Part;
export interface Source {
  url: string;
  bytes?: number;
  sha256?: string;
  /** 조각을 주지 않는 브라우저가 대신 받을 마디 서버의 주소. 뒤에 조각 번호를 붙인다. */
  relay?: string;
  /** 우리가 미리 조각내 올린 파일. 마디 서버로만 받는다. */
  split?: true;
}

type Sized = Required<Pick<Source, "url" | "bytes" | "sha256">> & Pick<Source, "split">;
const from = (path: string, bytes: number, sha256: string) => ({ url: `${MODEL}/${path}`, bytes, sha256 });
export const PARTS: Record<Part, Sized> = {
  config: from("onnx/tts.json", 8_253, "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09"),
  letters: from("onnx/unicode_indexer.json", 277_676, "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f"),
  voice: from("voice_styles/M1.json", 291_748, "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b"),
  duration: from("onnx/duration_predictor.onnx", 3_700_147, "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db"),
  text: from("onnx/text_encoder.onnx", 36_416_150, "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff"),
  vector: from("onnx/vector_estimator.onnx", 256_534_781, "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c"),
  sound: from("onnx/vocoder.onnx", 101_424_195, "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba"),
};

/** 같은 모델의 숫자를 짧게 줄인 판(light/quantize.py). 메모리가 적은 iPhone에서 쓴다. 조각마다 파일 하나다. */
const LIGHT_MODEL = "https://raw.githubusercontent.com/emperpor1024-png/madi/16770dceda13c57e3b94e5725f029274a0057c4d";
const light = (name: string, bytes: number, sha256: string): Sized => ({ url: `${LIGHT_MODEL}/${name}`, bytes, sha256, split: true });
export const LIGHT_PARTS: Record<Part, Sized> = {
  ...PARTS,
  duration: light("duration_predictor.onnx", 1_187_680, "8dc4d0583c785865bbcdcdbe969e2a3a5406874a6840978479d32b771ea506bd"),
  text: light("text_encoder.onnx", 9_701_275, "31b246eb223a61ee40a0d48ea7e9fd2193a63b16940003210df7506007fc6a39"),
  vector: light("vector_estimator.onnx", 65_668_807, "5e81c7d8417e2bec5edbb2c30dd02b56314c109962b16af5f8b5c50df7051924"),
  sound: light("vocoder.onnx", 51_041_509, "d74d84d988672bf3404ab5cf524347c6f0d6d20bff134f3507551a57ab50fb71"),
};

/** 받은 파일이 우리가 정한 것이 아니거나 받지 못했다. 까닭을 앞에 적는다. */
export class BadFile extends Error {
  constructor(readonly why: "network" | "status" | "html" | "size" | "hash", { url }: Source, detail: unknown) {
    super(`${why} ${url.split("/").pop()} ${detail}`);
  }
}

/** 큰 파일은 연결이 느려지다 끊기기 쉽다. 이만큼씩 받아 저장하고, 끊기면 그 조각만 다시 받는다. */
export const PIECE = 4 * 1024 * 1024;
const AT_ONCE = 3;
const TRIES = 8;
/** 이만큼 한 바이트도 오지 않으면 끊긴 것으로 본다. */
const STALLED_MS = 20_000;

type Store = Pick<Cache, "match" | "put" | "delete">;
interface Net { get?: typeof fetch; rest?(ms: number): Promise<unknown> }

const pieceUrl = (source: Source, i: number) => `${source.url}?piece=${i}`;
export const count = (source: Source) => Math.ceil((source.bytes ?? 1) / PIECE);
/** 저장한 이름이 어느 파일의 것인지 */
export const fileOf = (kept: string) => kept.split("?piece=")[0]!;

/** 끝까지 확인한 파일에만 이 표시를 남긴다. */
export const isKept = async (cache: Pick<Cache, "match">, source: Source) => !!await cache.match(source.url);

export async function remove(cache: Store, source: Source): Promise<void> {
  await cache.delete(source.url);
  for (let i = 0; i < count(source); i++) await cache.delete(pieceUrl(source, i));
}

/** 조각의 첫 바이트와 끝 바이트 */
export const rangeOf = (source: Source, i: number) => ({ from: i * PIECE, to: Math.min((i + 1) * PIECE, source.bytes ?? 0) - 1 });
/** 조각을 청했는데 통째로 온 파일 */
const unranged = new WeakSet<Source>();

async function fetchPiece(source: Source, i: number, get: typeof fetch): Promise<Uint8Array<ArrayBuffer>> {
  const whole = count(source) === 1;
  const { from, to } = rangeOf(source, i);
  const relayed = !!source.relay && (!!source.split || (!whole && unranged.has(source)));
  const stop = new AbortController();
  let stalled = setTimeout(() => stop.abort(), STALLED_MS);
  try {
    const response = await get(relayed ? `${source.relay}/${i}` : source.url, { signal: stop.signal, ...(whole || relayed ? {} : { headers: { range: `bytes=${from}-${to}` } }) });
    // Safari는 조각을 청해도 파일을 통째로(200) 받을 때가 있다. 큰 파일은 도중에 끊기므로 받지 않고 마디 서버에 조각을 청한다.
    if (!whole && !relayed && response.status === 200 && source.relay && !response.headers.get("content-type")?.includes("text/html")) {
      stop.abort();
      unranged.add(source);
      return await fetchPiece(source, i, get);
    }
    if (response.status !== (whole || relayed ? 200 : 206) || !response.body) throw new BadFile("status", source, response.status);
    // 와이파이 로그인 화면은 200으로 오기도 한다.
    if (response.headers.get("content-type")?.includes("text/html")) throw new BadFile("html", source, response.url);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const reader = response.body.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      clearTimeout(stalled);
      stalled = setTimeout(() => stop.abort(), STALLED_MS);
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (source.bytes && bytes.length !== to - from + 1) throw new BadFile("size", source, `${bytes.length}/${to - from + 1}`);
    return bytes;
  } finally {
    clearTimeout(stalled);
  }
}

/** 빠진 조각만 받아 저장하고, 다 모이면 SHA-256을 확인한다. 다르면 모두 지운다. */
export async function store(cache: Store, source: Source, got: (bytes: number) => void, { get = fetch, rest = (ms) => new Promise((done) => setTimeout(done, ms)) }: Net = {}): Promise<void> {
  const pieces = count(source);
  const size = (i: number) => Math.min(PIECE, (source.bytes ?? 0) - i * PIECE);
  if (await isKept(cache, source)) return got(source.bytes ?? 0);
  let next = 0;
  let failed = false;
  const work = async () => {
    while (next < pieces && !failed) {
      const i = next++;
      if (!await cache.match(pieceUrl(source, i))) {
        let bytes: Uint8Array<ArrayBuffer> | undefined;
        for (let tried = 1; !bytes; tried++) {
          bytes = await fetchPiece(source, i, get).catch(async (e) => {
            // 정해진 답은 다시 물어도 같다. 끊기거나 서버가 바쁜 것만 다시 받는다.
            const again = !(e instanceof BadFile) || e.why === "size" || (e.why === "status" && /(429|5\d\d)$/.test(e.message));
            if (failed || !again || tried === TRIES) {
              failed = true;
              throw e instanceof BadFile ? e : new BadFile("network", source, `${i + 1}/${pieces} ${e}`);
            }
            await rest(1_000 * 2 ** (tried - 1));
            return undefined;
          });
        }
        await cache.put(pieceUrl(source, i), new Response(bytes)).catch((e) => { failed = true; throw e; });
      }
      got(size(i));
    }
  };
  // 하나가 실패해도 받던 조각은 저장까지 마친 뒤에 끝낸다.
  const ends = await Promise.allSettled(Array.from({ length: AT_ONCE }, work));
  const bad = ends.find((end) => end.status === "rejected");
  if (bad) throw bad.reason;
  if (source.sha256) {
    const hash = sha256.create();
    for (let i = 0; i < pieces; i++) hash.update(new Uint8Array(await (await cache.match(pieceUrl(source, i)))!.arrayBuffer()));
    const sum = Array.from(hash.digest(), (b) => b.toString(16).padStart(2, "0")).join("");
    if (sum !== source.sha256) {
      await remove(cache, source);
      throw new BadFile("hash", source, sum);
    }
  }
  await cache.put(source.url, new Response("ok"));
}

/** 저장한 조각을 이어 붙인다. 조각마다 바로 옮겨 담아 원본이 두 벌이 되지 않게 한다. */
export async function load(cache: Pick<Cache, "match">, source: Source): Promise<Uint8Array<ArrayBuffer>> {
  const piece = async (i: number) => new Uint8Array(await (await cache.match(pieceUrl(source, i)))!.arrayBuffer());
  if (count(source) === 1) return piece(0);
  const all = new Uint8Array(source.bytes!);
  for (let i = 0; i < count(source); i++) all.set(await piece(i), i * PIECE);
  return all;
}

/** 만든 소리가 쓸 만하면 필요한 만큼만 잘라 준다. */
export function soundOf(made: Float32Array, samples: number): Float32Array<ArrayBuffer> {
  if (!(samples > 0) || made.length < samples) throw new Error(`bad length ${made.length}/${samples}`);
  const sound = Float32Array.from(made.subarray(0, samples));
  if (!sound.every(Number.isFinite)) throw new Error("bad sound");
  return sound;
}

/** 이보다 작으면 소리가 없는 것으로 본다. 모델이 앞뒤에 붙이는 조용한 곳은 0.002를 넘지 않는다. */
const SILENT = 0.005;
/** 여린 첫소리와 끝소리가 잘리지 않게 앞뒤로 남기는 시간(초) */
const EDGE = 0.05;

/** 모델은 말 앞에 0.5초쯤, 뒤에 0.3~0.7초쯤 빈 소리를 붙인다. 바로 말하고, 쉬는 시간은 읽는 쪽이 정하게 잘라 낸다. */
export function trimmed(sound: Float32Array<ArrayBuffer>, rate: number): Float32Array<ArrayBuffer> {
  const heard = (x: number) => Math.abs(x) > SILENT;
  const from = sound.findIndex(heard);
  if (from < 0) return sound;
  const edge = Math.round(EDGE * rate);
  return sound.slice(Math.max(0, from - edge), sound.findLastIndex(heard) + 1 + edge);
}
