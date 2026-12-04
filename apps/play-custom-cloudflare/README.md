# play-custom-cloudflare

`@vultro/play-shared` 的 Cloudflare 运行时 app，演示 **`cloudflare.frameworkEntry` 组合模式**：自定义 Worker 入口与 Vultro 运行时共存。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-cf`（Durable Objects + Worker + R2）
- 自定义入口：`src/index.ts` —— `prefix`（`/v1`）下的请求交给 Vultro
  运行时（Convex API / 同步 / 系统接口），其余请求由这个文件的
  default export 处理（示例返回 `custom api`）
- **`prefix` 必须配置**：框架用它划分路由边界，缺失时配置解析直接报错
- `run_worker_first: true`：所有请求先进入 Worker，静态资源由自定义入口
  通过 `env.ASSETS.fetch(request)` 提供

```bash
bun run dev                 # http://localhost:8787
bun run test:playwright     # Playwright，独立使用 8787 端口
bun run build               # dist/play（Worker）+ dist/client
bun run deploy              # vite build && wrangler deploy
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```

Dashboard / E2E 的 admin 说明见 `packages/play-shared/README.md`。
