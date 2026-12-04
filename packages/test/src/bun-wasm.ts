/**
 * 测试环境的 Bun WASM 兼容层。
 *
 * `bun test` 直接由 Bun 加载源码，不经过 Vite；有些包（Convex Auth 依赖的
 * `password-hash-wasm`）会 `import wasm from "./xxx_bg.wasm"`，Bun 把它解析
 * 成绝对路径字符串，库随后 `fetch(path)` 会失败。这里把本地 `.wasm` 路径
 * 交给 `Bun.file()` 读取，返回标准 `Response`。
 *
 * `createTestBackend()` 会自动调用它；单独使用 Runtime 的测试可以手动调用。
 */

let installed = false;

/** 幂等安装兼容层；多次调用只包一层 fetch。 */
export function installBunWasmFetch(): void {
  if (installed) return;
  if (typeof Bun === "undefined" || typeof globalThis.fetch !== "function") return;
  installed = true;
  const originalFetch = globalThis.fetch;

  const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (
      target &&
      target.endsWith(".wasm") &&
      (target.startsWith("file:") || target.startsWith("/"))
    ) {
      const file = Bun.file(target);
      if (await file.exists()) return new Response(file);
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
