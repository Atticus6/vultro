---
title: 运行时选项
description: createBunRuntime 的 dataDir / database / postgres / mysql / blobs / prefix 等参数。
---

`createBunRuntime()` 负责三件事：

1. 把 `Bun.SQL` 适配成 core 的异步存储后端；
2. 把 HTTP 请求交给 core 的 `createHttpApi`；
3. 把 WebSocket 连接交给 core 的 `SyncEngine`。

## 基础参数

```ts
const runtime = await createBunRuntime({
  schema,
  modules,
  components,
  dataDir: ".vultro",
  deploymentUrl: "https://api.example.com",
  prefix: "/v1",
  adminToken: process.env.VULTRO_ADMIN_TOKEN,
});
```

| 参数             | 说明                                      |
| ---------------- | ----------------------------------------- |
| `schema`         | `defineSchema()` 的返回值                 |
| `modules`        | 函数模块映射                              |
| `components`     | codegen 生成的组件注册表                  |
| `dataDir`        | SQLite 与文件字节的目录，默认 `.vultro`   |
| `deploymentUrl`  | `ctx.storage.getUrl()` 返回绝对地址时使用 |
| `prefix`         | API 前缀，handler 会自动剥离              |
| `adminToken`     | 系统接口的 admin token                    |
| `trustLocalhost` | 是否信任本机请求，默认 `true`             |

## 数据库三选一

```ts
// 1. dataDir（推荐）：SQLite 文件 + blobs 在同一个目录
await createBunRuntime({ modules, dataDir: ".vultro" });

// 2. 直接传 Bun.SQL 或文件 / 目录
await createBunRuntime({ modules, database: "./data/app.sqlite" });

// 3. 外部 Postgres / MySQL
await createBunRuntime({ modules, postgres: pgClient });
await createBunRuntime({ modules, mysql: mysqlConnection });
```

`dataDir` 与 `database` 不能同时传；`database` / `postgres` / `mysql` 三选一。
外部 client 的生命周期由调用方管理，运行时不负责关闭。

## 为什么复用 D1 异步存储路径

`Bun.SQL` 是异步 API，而 core 的同步 `DocumentStore` 需要同步 `exec()`。Bun 版没有
重写一套存储，而是复用 `D1CachedDocumentStore`：

- 内存 Map 做读写缓存；
- 提交异步落到 SQL；
- 接口与同步 store 完全一致。

因此事务、索引、查询构建器和 schema 校验与 Cloudflare 版走同一份代码。

## 实时订阅

`createBunRuntime` 会通过 `runtime.setCommitListener()` 把每次提交转给
`SyncEngine`。Bun 没有独立 Sync DO，提交通知必须在同一进程内完成。

## Handler

```ts
const handler = createBunHandler(runtime, {
  // 可选：自定义 admin token / trustLocalhost / deploymentUrl
});

Bun.serve({
  port: 3000,
  routes: { "/": index },
  fetch: (req, server) => handler.fetch(req, server),
  websocket: handler.websocket,
});
```

handler 是纯对象 `{ fetch, websocket }`，可以展开进任意 `Bun.serve` 配置，也能
在测试里直接调用。

## 单进程限制

- 事务串行化依赖单进程 Mutex，不要开多个进程写同一个 SQLite 文件；
- 定时任务用 `setTimeout`，进程退出后到点任务会在下次启动时重新安排；
- 水平扩展需要外部 SQL（Postgres / MySQL）与额外协调，当前实现面向单实例。
