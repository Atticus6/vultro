/**
 * 默认 QuickJS variant 加载器（Bun / Node 使用）。
 *
 * 为什么单独拆成一个模块：
 * - Cloudflare 构建必须完全排除这份实现（CF 由 `@vultro/cf` 注入静态
 *   `?module` wasm 的 variant），把默认加载器放在独立入口后，Vite 插件可以
 *   只把 `@vultro/core/quickjs-default` 别名成占位模块，而不会影响
 *   `@vultro/cf` 自己对 wasmfile variant 的静态引用。
 * - Bun / Node 构建会把它拆成独立的懒加载 chunk；只有第一次执行 Dashboard
 *   Custom Query 时才会真正加载 WASM。
 *
 * 使用 wasmfile 而不是 singlefile：独立 `.wasm` 约 500KB，singlefile 把
 * WASM 内嵌进 JS 后约 1.4MB。Bun / Node 都能直接从 node_modules 读取文件。
 */
export async function loadDefaultQuickJsVariant(): Promise<unknown> {
  const module = await import("@jitl/quickjs-wasmfile-release-sync");
  return module.default;
}
