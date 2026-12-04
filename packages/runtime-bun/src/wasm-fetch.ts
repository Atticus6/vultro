/**
 * Bun 的 `fetch(file://)` 兼容层。
 *
 * 为什么需要：有些 npm 包（例如 `password-hash-wasm`，Convex Auth 依赖它）
 * 会 `import wasm from "./xxx_bg.wasm"`，Bun 把这种 import 解析成**绝对路径
 * 字符串**，库随后把它交给 `fetch()` 加载。Bun 的 fetch 不支持 file:// 或
 * 绝对路径，于是 WASM 初始化直接失败。
 *
 * 这里只拦截「file: URL 或绝对路径的 .wasm」，用 `Bun.file()` 读成
 * `Response` 交给库；其它请求原样交还给原生 fetch，不影响业务代码。
 *
 * 用 Vite 构建时 `@vultro/vite-plugin` 会把 `.wasm` 内嵌成
 * `WebAssembly.Module`，因此这个兼容层主要服务 `bun test`、`apps/custom`
 * 这类不经过 Vite 的 Bun 进程。
 */

let installed = false;

/** 幂等安装；多次调用只包一层 fetch。 */
export function installBunWasmFetch(): void {
  if (installed) return;
  if (typeof Bun === "undefined" || typeof globalThis.fetch !== "function") return;
  installed = true;
  const originalFetch = globalThis.fetch;

  const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (target && isLocalWasmTarget(target)) {
      const file = Bun.file(target);
      if (await file.exists()) {
        return new Response(file);
      }
    }
    return await originalFetch(input, init);
  }) as typeof fetch;
  // 保留原生 fetch 上的附加方法（例如 Bun 的 preconnect）。
  for (const key of Object.getOwnPropertyNames(originalFetch)) {
    const descriptor = Object.getOwnPropertyDescriptor(originalFetch, key);
    if (!descriptor) continue;
    try {
      Object.defineProperty(wrappedFetch, key, descriptor);
    } catch {
      // 某些内建属性不可重定义，忽略即可。
    }
  }
  globalThis.fetch = wrappedFetch;
}

/** 只处理本地 WASM 文件，避免影响普通请求。 */
function isLocalWasmTarget(target: string): boolean {
  if (!target.endsWith(".wasm")) return false;
  // Windows 的盘符绝对路径（C:\... / C:/...）也要拦截。
  return (
    target.startsWith("file:") || target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)
  );
}
