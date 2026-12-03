import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
import quickJsWasmModule from "./quickjs.wasm?module";
import { newVariant } from "quickjs-emscripten-core";
import { setCustomQueryVariant } from "@vultro/core";

/**
 * Cloudflare Workers 不允许动态实例化 WASM 字节码，只允许静态 wasm module。
 * 这里把 wasm 以 `?module` 方式导入，并注入给 core 的 Custom Query 执行器。
 *
 * `quickjs.wasm` 复制自 `@jitl/quickjs-wasmfile-release-sync@0.32.0`
 * （MIT License），仅作为 Vite/Workers 的静态 WASM module 使用。
 */
setCustomQueryVariant(
  newVariant(baseVariant, {
    wasmModule: quickJsWasmModule,
  }),
);
