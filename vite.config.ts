import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import preact from "@preact/preset-vite";
import { defineConfig, type Plugin } from "vite";

/** Cloudflare는 25MiB가 넘는 파일을 받지 않는다. 집사 목소리를 돌리는 실행 파일(28MB)은 눌러 담고 기기에서 푼다. */
function ortWasm(name: string, binary: string): Plugin {
  let building = false;
  return {
    name,
    configResolved(config) { building = config.command === "build"; },
    resolveId: (id) => (id === name ? `\0${name}` : undefined),
    load(id) {
      if (id !== `\0${name}`) return;
      if (!building) return `export default "";`;
      const file = createRequire(import.meta.url).resolve(`onnxruntime-web/${binary}`);
      const ref = this.emitFile({ type: "asset", name: `${name.split(":")[1]}.bin`, source: gzipSync(readFileSync(file), { level: 9 }) });
      return `export default import.meta.ROLLUP_FILE_URL_${ref};`;
    },
    // 묶음이 원래 파일도 따라 넣는다. 쓰지 않는 데다 너무 커서 배포가 막히므로 뺀다.
    generateBundle(_, bundle) {
      for (const file of Object.keys(bundle)) if (file.endsWith(".wasm")) delete bundle[file];
    },
  };
}

export default defineConfig({
  plugins: [preact(), ortWasm("virtual:ort-wasm", "ort-wasm-simd-threaded.asyncify.wasm"), ortWasm("virtual:ort-wasm-light", "ort-wasm-simd-threaded.wasm")],
  build: { target: "es2022" },
  worker: { format: "es" },
});
