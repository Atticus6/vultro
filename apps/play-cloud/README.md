# play-cloud

`@vultro/play-shared` 的 Cloud（`workerd`）运行时 app。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-cloud`（极简 `workerd` `.capnp` + Vite 编排）
- dev server：Vite 前端 + 本地 `workerd` 进程（同一端口 `8790`）

```bash
bun run dev                 # http://localhost:8790（Vite + 本地 workerd）
bun run test:e2e            # 官方 Convex 客户端 E2E
bun run test:playwright     # Playwright，独立使用 8790 端口
bun run build               # dist/client + dist/server/index.js（Cloudflare Worker 产物）
```
