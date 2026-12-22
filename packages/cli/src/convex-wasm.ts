/** 将 Convex 依赖的 WASM 静态导入解析为 WebAssembly.Module。 */
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "rolldown";

/** Convex 的 WASM import 默认导出已编译模块，胶水代码负责提供实例的 imports。 */
export function convexWasmModuleSource(file: string): string {
  const encoded = readFileSync(file).toString("base64");
  return `export default new WebAssembly.Module(Uint8Array.from(atob(${JSON.stringify(encoded)}), c => c.charCodeAt(0)));`;
}

let installed = false;

/** 仅描述使用的 Bun API，导入 CLI 的 Node 项目不必安装 Bun 类型。 */
interface BunWasmLoader {
  plugin(options: {
    name: string;
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        load: (file: { path: string }) => { contents: string; loader: "js" },
      ): void;
    }): void;
  }): void;
}

/** 为 codegen 在当前解释器中加载依赖提供相同的 WASM 语义。 */
export function enableConvexWasmImports(): void {
  if (installed) return;
  installed = true;
  const bun = (globalThis as { Bun?: BunWasmLoader }).Bun;
  if (bun) {
    bun.plugin({
      name: "vultro-convex-wasm",
      setup(build) {
        build.onLoad({ filter: /\.wasm$/ }, ({ path }) => ({
          contents: convexWasmModuleSource(path),
          loader: "js",
        }));
      },
    });
    return;
  }
  // Node 的 ESM load hook 仅处理已经确定的本地 .wasm 模块，其它请求原样交给原 loader。
  // 不同工作区的 @types/node 可能还没有声明 registerHooks，这里用最小结构收窄。
  const registerHooks = (
    nodeModule as unknown as {
      registerHooks?: (hooks: {
        load(
          url: string,
          context: unknown,
          nextLoad: (url: string, context: unknown) => unknown,
        ): unknown;
      }) => void;
    }
  ).registerHooks;
  registerHooks?.({
    load(url, context, nextLoad) {
      if (url.startsWith("file:") && new URL(url).pathname.endsWith(".wasm")) {
        return {
          format: "module",
          source: convexWasmModuleSource(fileURLToPath(url)),
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

/** 在本地构建中把 WASM 作为模块交给 JS 胶水代码，而不是由 Nitro 自动链接 WASM imports。 */
export function convexWasmPlugin(): Plugin {
  const prefix = "\0vultro:wasm:";
  return {
    name: "vultro-convex-wasm",
    resolveId: {
      order: "pre",
      filter: { id: /\.wasm$/ },
      handler(id, importer) {
        const file = isAbsolute(id)
          ? id
          : importer && id.startsWith(".")
            ? resolve(dirname(importer), id)
            : undefined;
        // 使用 JS 后缀，避免 Nitro 再把虚拟模块的源码当成 WASM 字节。
        return file ? prefix + file + ".js" : null;
      },
    },
    load(id) {
      if (!id.startsWith(prefix)) return null;
      const file = id.slice(prefix.length, -".js".length);
      this.addWatchFile(file);
      return convexWasmModuleSource(file);
    },
  };
}
