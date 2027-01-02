// 여는 차례와 설정에 따라 메모리가 얼마나 드는지 잰다.
import { readFileSync } from "node:fs";
import * as ort from "onnxruntime-web/wasm";
import { idsOf } from "../src/shared/butler.ts";
const [order, opts] = [process.argv[2], JSON.parse(process.argv[3])];
ort.env.wasm.numThreads = 1; ort.env.logLevel = "error";
let heap; const Mem = WebAssembly.Memory; WebAssembly.Memory = function (d) { return (heap = new Mem(d)); }; const M = WebAssembly.instantiate; WebAssembly.instantiate = async (...a) => { const r = await M(...a); const i = r.instance ?? r; heap = Object.values(i.exports).find((x) => x instanceof Mem) ?? heap; return r; };
const names = { d: "duration_predictor", t: "text_encoder", v: "vector_estimator", s: "vocoder" }, S = {}, log = [];
const mb = () => `${order[log.length] ?? ""}${heap ? Math.round(heap.buffer.byteLength / 1e6) : "?"}`;
for (const k of order) { S[k] = await ort.InferenceSession.create(readFileSync(`out/${names[k]}.onnx`), { executionProviders: ["wasm"], ...opts }); log.push(mb()); }
const json = (p) => JSON.parse(readFileSync(p, "utf8")), config = json("full/tts.json"), letters = json("full/unicode_indexer.json"), voice = json("full/M1.json");
const T = (x, d, t = "float32") => new ort.Tensor(t, x, d), table = ({ dims, data }) => T(Float32Array.from(data.flat(Infinity)), dims), run = async (s, f) => (await s.run(f))[s.outputNames[0]];
const style = table(voice.style_ttl), dp = table(voice.style_dp), rate = config.ae.sample_rate, chunk = config.ae.base_chunk_size * config.ttl.chunk_compress_factor, depth = config.ttl.latent_dim * config.ttl.chunk_compress_factor;
const times = [];
for (const text of ["네, 말씀하십시오.", "네, 말씀하십시오.", "내일 서울은 맑고 낮 기온은 삼 도입니다. 오후 세 시에 회의가 있습니다."]) {
  const t0 = performance.now(), ids = idsOf(text, "ko", letters), n = ids.length, text_ids = T(BigInt64Array.from(ids, BigInt), [1, n], "int64"), text_mask = T(new Float32Array(n).fill(1), [1, 1, n]);
  const sec = Number((await run(S.d, { text_ids, style_dp: dp, text_mask })).data[0]) / 1.07, text_emb = await run(S.t, { text_ids, style_ttl: style, text_mask }), L = Math.ceil(sec * rate / chunk);
  let latent = T(new Float32Array(depth * L).fill(0.1), [1, depth, L]);
  for (let i = 0; i < 5; i++) latent = await run(S.v, { noisy_latent: latent, text_emb, style_ttl: style, text_mask, latent_mask: T(new Float32Array(L).fill(1), [1, 1, L]), current_step: T(Float32Array.of(i), [1]), total_step: T(Float32Array.of(5), [1]) });
  await run(S.s, { latent }); times.push(Math.round(performance.now() - t0));
}
console.log("MEM", order, JSON.stringify(opts), "열 때", log.join(" "), "말한 뒤", Math.round(heap.buffer.byteLength / 1e6), "rss", Math.round(process.memoryUsage().rss / 1e6), "ms", times.join(" "));
