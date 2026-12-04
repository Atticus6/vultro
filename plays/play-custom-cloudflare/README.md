# play-custom-cloudflare

`@vultro/play-shared` 的 Cloudflare 运行时 app，演示 **`cloudflare.frameworkEntry` 组合模式**：自定义入口（TanStack Start）与 Vultro 运行时共存于同一个 Worker。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-cf`（Durable Objects + Worker + R2）
- 自定义入口：`src/server.ts` —— **一个文件同时是两个框架的入口**：
  - TanStack Start 自动检测它作为自定义 server entry
    （`@tanstack/react-start/server-entry`）；
  - Vultro 的 `cloudflare.frameworkEntry` 指向它，生成的 Worker 主入口把
    `prefix`（`/v1`）下的请求留给 Vultro 运行时（Convex API / 同步 /
    系统接口），其余请求转发给它（TanStack Start 的 SSR 页面与路由）。
- **`prefix` 必须配置**：框架用它划分路由边界，缺失时配置解析直接报错
- 静态资源走 assets-first（插件在 frameworkEntry 模式下强制
  `not_found_handling: "none"`）：命中静态文件由 Cloudflare Assets 直接托管，
  未命中的请求落到 Worker；TanStack 的 handler 接收完整的 `(request, env, ctx)`

```bash
bun run dev                 # http://localhost:8791
bun run test:playwright     # Playwright，独立使用 8791 端口
bun run build               # dist/server（Worker，含 TanStack SSR）+ dist/client
bun run deploy              # vite build && wrangler deploy
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```

Dashboard / E2E 的 admin 说明见 `packages/play-shared/README.md`。
