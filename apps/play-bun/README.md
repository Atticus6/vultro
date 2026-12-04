# play-bun

`@vultro/play-shared` 的 Bun 运行时 app。

- 业务函数与 React UI：`packages/play-shared`
- 运行时：`@vultro/runtime-bun`（`Bun.serve` + `Bun.SQL`）
- dev server：Vite 前端 + Bun runtime（in-process middleware，同一端口）

```bash
bun run dev                 # http://localhost:8788
bun run test:playwright     # Playwright，独立使用 8788 端口
bun run build               # dist/client + dist/server
bun run start               # 运行构建后的 Bun 服务器
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```
