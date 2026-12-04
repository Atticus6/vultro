---
title: Bun
description: 用 Bun.serve + Bun.SQL 运行 Vultro，单进程就是一个完整后端。
---

Bun 运行时把内核接到 `Bun.serve` 与 `Bun.SQL` 上，适合自托管、单机部署或本地
开发。它没有 Durable Object，事务串行化由进程内 Mutex 完成。

## 快速开始

```bash
cd plays/play-bun
bun run dev
```

打开 <http://localhost:8788>。dev server 会同时启动：

- Vite 前端；
- 一个真正的 Bun 子进程（`Bun.serve` + `Bun.SQL`）；
- Vite 把 `/v1/*`（HTTP 与 WebSocket）通过 Unix socket 转发给后端。

数据默认在：

```text
plays/play-bun/.vultro/
  data.sqlite
  blobs/objects/<storageId>
```

## 手动组合

```ts
import { createBunHandler, createBunRuntime } from "@vultro/runtime-bun";
import index from "./index.html";

const runtime = await createBunRuntime({
  schema,
  modules,
  dataDir: ".vultro",
});

const handler = createBunHandler(runtime);

Bun.serve({
  port: 3000,
  routes: { "/": index },
  fetch(req, server) {
    return handler.fetch(req, server);
  },
  websocket: handler.websocket,
});
```

注意两点：

- `routes` 只注册 `"/"`，不要用 `"/*"` 吞掉 `/api/*`；
- 必须把 `server` 传给 `handler.fetch`，WebSocket 升级依赖它。

## 配置

```ts
// vultro.config.ts
import { defineConfig } from "@vultro/core/config";

export default defineConfig({
  convexDir: "convex",
  runtime: "bun",
  prefix: "/v1",
  bun: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
```

## 继续阅读

- [运行时选项](/docs/bun/runtime)
- [文件存储后端](/docs/bun/storage)
- [构建与部署](/docs/bun/deploy)
