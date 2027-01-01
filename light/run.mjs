// 마디와 같은 onnxruntime-web(WASM, 한 줄기)으로 돌려 시간, 메모리, 소리를 잰다. 실행: run.mjs <모델 폴더 넷을 쉼표로> <나올 폴더> <다듬는 횟수>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as ort from "onnxruntime-web";
import { idsOf } from "../src/shared/butler.ts";
const [dirs, out, steps] = [process.argv[2].split(","), process.argv[3], Number(process.argv[4])];
const at = (i) => dirs[i] ?? dirs.at(-1);
mkdirSync(out, { recursive: true });
ort.env.wasm.numThreads = 1; ort.env.logLevel = "error";
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const config = json("full/tts.json"), letters = json("full/unicode_indexer.json"), voice = json("full/M1.json");
const table = ({ dims, data }) => new ort.Tensor("float32", Float32Array.from(data.flat(Infinity)), dims);
const styleText = table(voice.style_ttl), styleDuration = table(voice.style_dp);
const mb = () => Math.round(process.memoryUsage().rss / 1e6);
let peak = 0; const note = () => { peak = Math.max(peak, mb()); };
const begun = Date.now();
const open = async (i, name) => { let bytes = readFileSync(`${at(i)}/${name}.onnx`); const s = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] }); note(); bytes = null; globalThis.gc?.(); return s; };
const duration = await open(0, "duration_predictor"), textEncoder = await open(1, "text_encoder"), vector = await open(2, "vector_estimator"), vocoder = await open(3, "vocoder");
const opened = Date.now() - begun; const settled = mb();
let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) + 0.5) / 4294967296;
const normal = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
const run = async (s, f) => (await s.run(f))[s.outputNames[0]];
const rate = config.ae.sample_rate, chunk = config.ae.base_chunk_size * config.ttl.chunk_compress_factor, depth = config.ttl.latent_dim * config.ttl.chunk_compress_factor;
const LINES = ["네, 말씀하십시오.", "네, 말씀하십시오. 무엇을 도와드릴까요?", "내일 서울은 맑고 낮 기온은 삼 도입니다. 오후 세 시에 회의가 있습니다.", "새해 복 많이 받으십시오."];
const times = [];
for (const [n, text] of LINES.entries()) {
  seed = 7 + n; const since = performance.now();
  const ids = idsOf(text, "ko", letters);
  const text_ids = new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]), text_mask = new ort.Tensor("float32", new Float32Array(ids.length).fill(1), [1, 1, ids.length]);
  const raw = Number((await run(duration, { text_ids, style_dp: styleDuration, text_mask })).data[0]);
  // 길이가 조금만 달라도 소리끼리 견줄 수 없어, 길이는 원본이 정한 것을 쓴다.
  const kept = `length-${n}.txt`; let seconds = raw / 1.07;
  if (out === "out-full") writeFileSync(kept, String(seconds)); else seconds = Number(readFileSync(kept, "utf8"));
  const text_emb = await run(textEncoder, { text_ids, style_ttl: styleText, text_mask });
  const samples = Math.floor(seconds * rate), length = Math.ceil(samples / chunk);
  const latent_mask = new ort.Tensor("float32", new Float32Array(length).fill(1), [1, 1, length]);
  let latent = new ort.Tensor("float32", Float32Array.from({ length: depth * length }, normal), [1, depth, length]);
  for (let step = 0; step < steps; step++) latent = await run(vector, { noisy_latent: latent, text_emb, style_ttl: styleText, text_mask, latent_mask, current_step: new ort.Tensor("float32", [step], [1]), total_step: new ort.Tensor("float32", [steps], [1]) });
  const sound = (await run(vocoder, { latent })).data.subarray(0, samples); note();
  times.push([+(seconds).toFixed(2), Math.round(performance.now() - since), +(raw / 1.07).toFixed(3)]);
  writeFileSync(`${out}/${n}.f32`, Buffer.from(Float32Array.from(sound).buffer));
}
console.log(out, "steps", steps, "open", opened, "ms; rss after open", settled, "MB; peak", peak, "MB; [초, 만든 ms, 제 길이]", JSON.stringify(times));
