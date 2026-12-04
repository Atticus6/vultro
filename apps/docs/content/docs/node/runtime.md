---
title: 运行时与服务器
description: createNodeRuntime / createNodeServer 的参数、Unix socket、外部 SQL 与静态托管。
---

## createNodeRuntime

```ts
const runtime = await createNodeRuntime({
  schema,
  modules,
  components,
  dataDir: ".vultro",
  database: "data/app.sqlite", // 可选，与 dataDir 二选一
  postgres: pgClient, // 可选
  mysql: mysqlConnection, // 可选
  deploymentUrl: "https://api.example.com",
  prefix: "/v1",
  adminToken: process.env.VULTRO_ADMIN_TOKEN,
});
```

| 参数                 | 说明                                     |
| -------------------- | ---------------------------------------- |
| `schema`             | `defineSchema()`                         |
| `modules`            | 函数模块映射                             |
| `components`         | codegen 生成的组件                       |
| `dataDir`            | 默认 `.vultro`；SQLite 与 blobs 都在这里 |
| `database`           | SQLite 文件路径；与 `dataDir` 二选一     |
| `postgres` / `mysql` | 外部文档存储，三选一                     |
| `prefix`             | API 前缀                                 |
| `deploymentUrl`      | 存储 URL 的绝对地址                      |
| `adminToken`         | 系统接口 admin token                     |
| `trustLocalhost`     | 是否信任本机请求                         |

Node 版复用 `@vultro/runtime-bun` 的 SQL 形状转换模块；文件默认值来自
`@vultro/storage-local`（原生 SQLite + 本地文件夹），不会把 `Bun.SQL` /
`Bun.serve` 带进产物。

## createNodeServer

```ts
const server = await createNodeServer(runtime, {
  port: 3000,
  hostname: "0.0.0.0",
  staticDir: "dist/client",
  // 或者使用 Unix socket
  // unix: "/run/vultro.sock",
});
```

- `port` 与 `unix` 二选一；
- `staticDir` 不存在时只提供 API；
- 返回 `{ server, close }`，`close()` 会关闭 WebSocket、HTTP server 和 runtime；
- 静态文件服务会防止路径穿越，未知路径回退到 `index.html`。

WebSocket 由 `ws` 的 `WebSocketServer` 接到 `server` 上，路径判断与 Cloudflare /
Bun 一致。

## 外部 SQL

```ts
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const runtime = await createNodeRuntime({
  modules,
  postgres: pool,
});
```

`pg` / `mysql2` 只作为 `packages/runtime-node` 的 devDependencies 与真实 app 的依赖，
core 只保留 `PostgresClientLike` / `MysqlClientLike` 抽象接口。

## 事务与同步

Node 与 Bun 一样使用进程内 Mutex 串行化写入，`setCommitListener()` 直接通知同一
进程的 `SyncEngine`。单进程即单 shard，不需要分片配置。

## 限制

- 不要多进程写同一个 SQLite 文件；
- `node:sqlite` 需要 Node 22+；
- 长连接较多的部署需要调整反向代理的 idle timeout；
- 计划任务依赖进程存活，重启后会按 `runAt` 重新安排。
