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
 * wrangler 已被 Vultro 配置成 `run_worker_first: true`（所有请求先进
 * Worker），因此静态资源（TanStack 的 client bundle）需要在这里显式
 * 转发给 Cloudflare Assets。
 */
export default {
  async fetch(
    request: Request,
    env: { ASSETS: { fetch: (req: Request) => Promise<Response> } },
    _ctx: unknown,
  ) {
    const url = new URL(request.url);
    // TanStack 的 client bundle / 其它静态文件交给 Assets 托管。
    if (url.pathname.startsWith("/assets/")) {
      return env.ASSETS.fetch(request);
    }
    // TanStack 的 server entry 只接收 (request, opts?)——bindings 由
    // TanStack 自己的 Cloudflare 集成注入，这里不需要转发 env / ctx。
    return handler.fetch(request);
  },
};
