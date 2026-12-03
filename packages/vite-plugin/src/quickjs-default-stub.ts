/**
 * Cloudflare 构建的默认 QuickJS 加载器占位模块。
 *
 * `@vultro/core` 的 Custom Query 执行器在「平台没有注入 variant」时会
 * 动态 import `@vultro/core/quickjs-default`，由它加载 wasmfile variant。
 * 这份实现只适合 Bun / Node；Cloudflare 由 `@vultro/cf` 注入静态
 * `?module` wasm 的 variant，默认路径永远不会执行。
 *
 * Vite 插件在 runtime 为 cloudflare 时把 `@vultro/core/quickjs-default`
 * 别名到当前文件，从而让 Worker 产物里不再出现第二套 QuickJS 及其 WASM。
 *
 * 如果因为配置错误真的走到这里，返回 undefined 会让 core 抛出清晰的
 * “no QuickJS variant was provided” 错误，而不是静默加载一份错误实现。
 */
export async function loadDefaultQuickJsVariant(): Promise<unknown> {
  return undefined;
}
