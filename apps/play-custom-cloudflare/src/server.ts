import handler from "@tanstack/react-start/server-entry";

/**
 * frameworkEntry + TanStack Start 的组合服务入口。
 *
 * 这个文件同时是两个框架的入口：
 * - TanStack Start 自动检测 `src/server.ts` 作为它的自定义 server entry
 *   （`@tanstack/react-start/server-entry` 是它提供的可导入 handler）；
 * - Vultro 的 `cloudflare.frameworkEntry` 指向它，Vultro 生成的 Worker
 *   主入口把 `<prefix>` 下的请求留给 Vultro 运行时，其余转发到这里。
 *
 * TanStack 的 handler 自己处理静态资源（内部回退到 `env.ASSETS.fetch`）
 * 和 bindings 注入，所以这里只需要把 Cloudflare 的 `env` / `ctx`
 * 原样传过去，不需要做任何路径判断。
 */
export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    // TanStack 的类型只声明了 (request, opts?)，但 Cloudflare 官方示例
    // 就是直接 `fetch: handler.fetch`——运行时接收完整的 (request, env, ctx)。
    // @ts-expect-error handler 类型未声明 env / ctx。
    return handler.fetch(request, env, ctx);
  },
};
