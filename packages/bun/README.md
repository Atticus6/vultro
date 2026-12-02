# @vultro/bun

`@vultro/core` 的 **Bun 运行时适配层**：`Bun.serve` + `Bun.SQL`（SQLite 文件）。

## 用法

本包只提供 **handler**，`Bun.serve` 由应用自己启动：

```ts
import { createBunHandler, createBunRuntime } from "@vultro/bun";
import index from "./index.html";

const runtime = await createBunRuntime({
  schema,
  modules: { messages },
  database: ".vultro/data.sqlite",
});

const handler = createBunHandler(runtime);

Bun.serve({
  port: 3000,
  // 只把首页注册成 HTML 路由，其余路径都落到 fetch
  routes: { "/": index },
  // 必须传 server：WebSocket 升级要用 server.upgrade()
  fetch(req, server) {
    return handler.fetch(req, server);
  },
  websocket: handler.websocket,
});
```

### 为什么只给 handler，不给 server

- **路由编排属于应用层**：前端怎么挂（HTML 导入 / 静态目录 / 完全不要页面）、
  要不要加自己的路由，不该被库锁死；
- `Bun.HTMLBundle` 只能作为 `routes` 的值使用，塞进 `new Response()` 只会得到
  `"[object HTMLBundle]"`，所以 `Bun.serve` 必须在应用侧调用；
- handler 是纯对象（`{ fetch, websocket }`），可以展开进任意 `Bun.serve`
  配置，也能被测试直接调用。

### 注意 `routes` 的优先级

`routes` 的优先级**高于** handler 的 `fetch`。所以只注册 `"/": index`：
如果写成 `"/*": index`，`/health`、`/api/*` 会被 HTML 通配符吞掉，
全部返回页面而不是 JSON。

### 注意必须把 `server` 传给 handler

```ts
fetch(req, server) { return handler.fetch(req, server); }
```

WebSocket 升级依赖 `server.upgrade()`。写成 `fetch(req)` 会导致
`WS /api/<version>/sync` 直接 500，实时订阅完全不可用。

## 两个运行时的对应关系

| 能力       | Cloudflare（`@vultro/cf`） | Bun（本包）             |
| ---------- | -------------------------- | ----------------------- |
| HTTP       | Worker `fetch`             | `Bun.serve`             |
| 存储       | DO SQLite / D1             | `Bun.SQL` + SQLite 文件 |
| 事务串行化 | 单 DO 实例                 | 进程内 Mutex（单进程）  |
| WebSocket  | `WebSocketPair`            | `server.upgrade`        |
| 定时任务   | DO `alarm`                 | `setTimeout`            |
| 同步协议   | core 的 `SyncEngine`       | 同一个 `SyncEngine`     |

## 关键设计：复用 D1 异步存储路径

`Bun.SQL` 是异步 API，而 core 的同步 `DocumentStore` 需要同步 `exec()`。
本包没有重写一套存储，而是复用 core 已有的 `D1CachedDocumentStore`：
它用内存 Map 做读写缓存、把提交异步落到 SQL，接口与同步 store 完全一致。
`sql.ts` 只负责把 `Bun.SQL` 的返回形状（带 `count` / `command` 属性的数组）
转换成 D1 的 `{ results }` 形状。

好处是事务、索引、查询构建器、schema 校验全部与 Cloudflare 版走同一份代码。

## 实时订阅

`createBunRuntime` 会通过 `runtime.setCommitListener()` 把每次提交转给
`SyncEngine`。这是实时订阅的关键：Cloudflare 版由 `VultroDO` 的 `onCommit`
通知 `SyncDO`，Bun 版没有独立 DO，必须在同一进程内完成这次转发。

## 系统接口与「本机」信任

`_system/frontend/*`、`/api/json_schemas`、`/api/shapes2`、`/api/app_metrics/*`
这些系统接口只允许两类请求：

1. 携带正确 `adminToken`（`Authorization: Convex <token>`）；
2. 来自**本机**的连接（默认开启，方便本地开发）。

「是否本机」由 `server.requestIP()` 的真实 socket 地址判定，**不是** Host 头
（`Host` 客户端可伪造，用它会直接绕过鉴权）。

### 部署在反向代理后面时

同机 nginx / Caddy 转发后，socket 地址一律是 `127.0.0.1`，公网请求会被
误判成本机。为此只要请求带转发头（`x-forwarded-for` / `x-real-ip` /
`forwarded`），就**不再**认本机——真实来源只有代理知道，而这些头客户端
也能伪造，与其猜不如不信任。

这类部署请二选一：

```ts
// 1. 配 adminToken，系统接口只认 token
await createBunRuntime({ ..., adminToken: process.env.VULTRO_ADMIN_TOKEN });

// 2. 彻底关闭本机免 token
await createBunRuntime({ ..., trustLocalhost: false });
```
