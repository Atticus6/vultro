import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Plugin } from "vite";

/**
 * 把 `.wasm` 导入转换成内嵌 base64 的 `WebAssembly.Module` 模块。
 *
 * 为什么需要：
 * - Node ESM 不能直接 `import x from "./x.wasm"`；
 * - Bun 会把 `.wasm` 解析成文件路径字符串，库再 `fetch(path)` 会失败；
 * - Vite 8 内置的 wasm 处理只生成命名导出，而 `password-hash-wasm`
 *   （Convex Auth 的密码组件依赖）使用 `import wasmModule from "...wasm"`
 *   的 default 导入。
 *
 * 输出：
 *
 * ```js
 * const bytes = Uint8Array.from(atob("<base64>"), (char) => char.charCodeAt(0));
 * export default new WebAssembly.Module(bytes);
 * ```
 *
 * **只适用于 Node / Bun**：Cloudflare workerd 禁止 `new WebAssembly.Module`
 * （Wasm code generation disallowed by embedder），必须保留 wrangler 原生的
 * `.wasm` 导入。`vultroCodegen()` 会根据 `vultro.config.ts` 的 runtime 自动
 * 决定是否启用。
 */

/** 虚拟模块 id 前缀；带上文件绝对路径保证每个 wasm 独立。 */
export const WASM_MODULE_PREFIX = "\0vultro-wasm:";

/**
 * 把 `.wasm` 解析请求映射到虚拟模块 id。
 *
 * 返回 null 表示不是 wasm 导入；绝对路径 / 相对路径都会归一化，方便
 * `import "./x.wasm"` 和 `import "/abs/x.wasm"` 走同一条路径。
 */
export function resolveWasmModuleId(
  source: string,
  importer: string | undefined,
): string | null {
  if (!source.endsWith(".wasm")) return null;
  const file = source.split("?")[0] ?? source;
  const absolute =
    isAbsolute(file) || !importer ? file : resolve(dirname(importer), file);
  return `${WASM_MODULE_PREFIX}${absolute}`;
}

/** 生成内嵌 wasm 的 ESM 源码；不是 wasm 虚拟模块时返回 null。 */
export function loadWasmModuleCode(id: string): string | null {
  if (!id.startsWith(WASM_MODULE_PREFIX)) return null;
  const file = id.slice(WASM_MODULE_PREFIX.length);
  const base64 = readFileSync(file).toString("base64");
  return [
    "// 由 @vultro/vite-plugin 生成：内嵌 WASM，避免运行时依赖 fetch(file://)。",
    `const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (char) => char.charCodeAt(0));`,
    "export default new WebAssembly.Module(bytes);",
    "",
  ].join("\n");
}

/**
 * 独立的 wasm 插件。
 *
 * 供 Bun / Node 的嵌套服务端构建（`viteBuild({ configFile: false })`）和
 * 自定义入口手动使用；常规应用不需要自己挂载，`vultroCodegen()` 会按
 * runtime 自动启用。
 */
export function wasmModulePlugin(): Plugin {
  return {
    name: "vultro:wasm-module",
    enforce: "pre",
    resolveId(source, importer) {
      return resolveWasmModuleId(source, importer);
    },
    load(id) {
      return loadWasmModuleCode(id);
    },
  };
}
