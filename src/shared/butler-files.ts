import { sha256 } from "@noble/hashes/sha2.js";

/** 주인이 고른 샘플을 만든 판에 묶어 둔다. 판을 바꾸면 아래 크기와 확인값도 함께 바꿔야 받아진다. */
const MODEL = "https://huggingface.co/Supertone/supertonic-3/resolve/724fb5abbf5502583fb520898d45929e62f02c0b";

export type Part = "config" | "letters" | "voice" | "duration" | "text" | "vector" | "sound";
export type File = "wasm" | Part;
export interface Source { url: string; bytes?: number; sha256?: string }

const from = (path: string, bytes: number, sha256: string) => ({ url: `${MODEL}/${path}`, bytes, sha256 });
export const PARTS: Record<Part, Required<Source>> = {
  config: from("onnx/tts.json", 8_253, "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09"),
  letters: from("onnx/unicode_indexer.json", 277_676, "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f"),
  voice: from("voice_styles/M1.json", 291_748, "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b"),
  duration: from("onnx/duration_predictor.onnx", 3_700_147, "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db"),
  text: from("onnx/text_encoder.onnx", 36_416_150, "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff"),
  vector: from("onnx/vector_estimator.onnx", 256_534_781, "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c"),
  sound: from("onnx/vocoder.onnx", 101_424_195, "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba"),
};

/** 받은 파일이 우리가 정한 것이 아니다. 무엇이 달랐는지 앞에 적는다. */
export class BadFile extends Error {
  constructor(readonly why: "status" | "html" | "size" | "hash", { url }: Source, detail: unknown) {
    super(`${why} ${url.split("/").pop()} ${detail}`);
  }
}

/** 받으면서 바로 크기와 SHA-256을 센다. 통째로 메모리에 올리지 않는다. 다르면 흐름이 끊겨 저장되지 않는다. */
export async function store(cache: Pick<Cache, "put">, source: Source, got: (bytes: number) => void, get: typeof fetch = fetch): Promise<void> {
  const response = await get(source.url);
  // 206은 일부만 온 것이다. 와이파이 로그인 화면은 200으로 오기도 한다.
  if (response.status !== 200 || !response.body) throw new BadFile("status", source, response.status);
  if (response.headers.get("content-type")?.includes("text/html")) throw new BadFile("html", source, response.url);
  const hash = sha256.create();
  let bytes = 0;
  let bad: BadFile | undefined;
  const checked = response.body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, out) {
      bytes += chunk.length;
      if (source.sha256) hash.update(chunk);
      got(chunk.length);
      out.enqueue(chunk);
    },
    flush() {
      if (!source.sha256) return;
      const sum = Array.from(hash.digest(), (b) => b.toString(16).padStart(2, "0")).join("");
      // 정하는 것은 확인값이고, 크기는 왜 틀렸는지 알려 줄 뿐이다.
      if (sum !== source.sha256) throw (bad = bytes === source.bytes ? new BadFile("hash", source, sum) : new BadFile("size", source, bytes));
    },
  }));
  await cache.put(source.url, new Response(checked)).catch((e) => { throw bad ?? e; });
}

/** 만든 소리가 쓸 만하면 필요한 만큼만 잘라 준다. */
export function soundOf(made: Float32Array, samples: number): Float32Array<ArrayBuffer> {
  if (!(samples > 0) || made.length < samples) throw new Error(`bad length ${made.length}/${samples}`);
  const sound = Float32Array.from(made.subarray(0, samples));
  if (!sound.every(Number.isFinite)) throw new Error("bad sound");
  return sound;
}
