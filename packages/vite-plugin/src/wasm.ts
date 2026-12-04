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
 * 这样 Vite 构建出的 Node / Bun / Cloudflare 产物都能直接实例化，不依赖
 * 运行时的文件系统或 `fetch(file://)`。
 *
 * 注意：它也会被 Bun / Node 的**嵌套服务端构建**单独引用，因为那次
 * `viteBuild({ configFile: false })` 不会继承主配置里的插件。
 */
export function wasmModulePlugin(): Plugin {
  const prefix = "\0vultro-wasm:";
  return {
    name: "vultro:wasm-module",
    enforce: "pre",
    resolveId(source, importer) {
      if (!source.endsWith(".wasm")) return null;
      const file = source.split("?")[0] ?? source;
      const absolute =
        isAbsolute(file) || !importer ? file : resolve(dirname(importer), file);
      return `${prefix}${absolute}`;
    },
    load(id) {
      if (!id.startsWith(prefix)) return null;
      const file = id.slice(prefix.length);
      const base64 = readFileSync(file).toString("base64");
      return [
        "// 由 @vultro/vite-plugin 生成：内嵌 WASM，避免运行时依赖 fetch(file://)。",
        `const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (char) => char.charCodeAt(0));`,
        "export default new WebAssembly.Module(bytes);",
        "",
      ].join("\n");
    },
  };
}
