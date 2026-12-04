---
title: Node
description: 用 node:http + node:sqlite + ws 运行 Vultro，部署到任意 Node 22+ 主机。
---

Node 适配层不依赖 Bun 专属 API：HTTP 用 `node:http`，SQLite 用 `node:sqlite`，
WebSocket 用 `ws`。内核与同步协议和另外两个运行时完全一致。

## 快速开始

```bash
cd plays/play-node
bun run dev
```

打开 <http://localhost:8789>。dev server 会启动：

- Vite 前端；
- 一个 Node 子进程（jiti 加载 TS，Unix socket 与 Vite 共用端口）；
- `/v1/*` 由 Vite 转发。

## 手动组合

```ts
import { createNodeRuntime, createNodeServer } from "@vultro/runtime-node";
import { join } from "node:path";

const runtime = await createNodeRuntime({
  schema,
  modules,
  dataDir: ".vultro",
});

const server = await createNodeServer(runtime, {
  port: 3000,
  staticDir: join(process.cwd(), "dist/client"),
});

// 关闭
await server.close();
```

`createNodeServer` 会同时挂上 HTTP 与 WebSocket：

- `/api/*`、`/_storage/*`、`/health` 交给 Runtime；
- `/api/<version>/sync` 交给 `ws`；
- 其余请求回退到 `staticDir`。

## 配置

```ts
// vultro.config.ts
export default defineConfig({
  convexDir: "convex",
  runtime: "node",
  prefix: "/v1",
  node: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
```

## 继续阅读

- [运行时与服务器选项](/docs/node/runtime)
- [构建与部署](/docs/node/deploy)
