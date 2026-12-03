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
 *
 * 注意：这个模块会被 `@vultro/cf` 的入口间接加载，测试环境（Bun）没有
 * Vite 的 `?module` 转换，拿到的不是 `WebAssembly.Module`。此时不能注入
 * 一个无效 variant，否则会污染同进程内其它测试（例如 core 的 Custom
 * Query 测试）的全局 QuickJS 状态。真正的 Worker 构建里类型一定是
 * `WebAssembly.Module`，注入才会生效。
 */
if (
  typeof WebAssembly !== "undefined" &&
  quickJsWasmModule instanceof WebAssembly.Module
) {
  setCustomQueryVariant(
    newVariant(baseVariant, {
      wasmModule: quickJsWasmModule,
    }),
  );
}
