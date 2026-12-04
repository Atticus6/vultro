# play-cloudflare

`@vultro/play-shared` 的 Cloudflare 运行时 app。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-cf`（Durable Objects + Worker + R2）
- dev server：Vite + `@cloudflare/vite-plugin`，`vultro dev`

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
