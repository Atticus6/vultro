# play-node

`@vultro/play-shared` 的 Node 运行时 app。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-node`（`node:http` + `node:sqlite` + `ws`）
- dev server：Vite 前端 + Node runtime（in-process middleware，同一端口）

```bash
bun run dev                 # http://localhost:8789
bun run test:playwright     # Playwright，独立使用 8789 端口
bun run build               # dist/client + dist/server
bun run start               # node dist/server/index.js
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```
