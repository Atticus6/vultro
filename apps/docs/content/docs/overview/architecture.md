---
title: 架构
description: 内核、适配层、请求路径与扩展点；理解为什么同一份函数能跑在三个平台上。
---

Vultro 的分层目标只有一句话：**平台能力通过接口注入，而不是写进内核。**

## 分层

```text
┌──────────────────────────────────────────────┐
│  convex/ 业务函数（query / mutation / action） │
├──────────────────────────────────────────────┤
│  packages/core                               │
│  事务 · 查询 · 索引 · schema · 同步协议       │
│  HTTP API · Dashboard 兼容层 · 组件 · 调度    │
├───────────────┬──────────────┬───────────────┤
│ packages/runtime-cf   │ packages/runtime-bun │ packages/runtime-node │
│ DO + Worker   │ Bun.serve    │ node:http+ws  │
└───────────────┴──────────────┴───────────────┘
```

`packages/core` **不允许** import 任何 `cloudflare:*` 模块，也不允许出现
Durable Object / Worker 专属类型。平台能力只能通过这些扩展点注入：

- `SqlExecutor`：同步 SQL（DO SQLite / `bun:sqlite` / `node:sqlite`）；
- `D1DatabaseLike`：异步 SQL（D1 / `Bun.SQL` / Postgres / MySQL）；
- `SyncEngine` + `SyncSocketLike`：WebSocket 同步，平台只负责握手与发送；
- `setCommitListener()`：提交后通知同步层。

## 请求路径

一次 mutation 大致经过：

1. 客户端向 `/api/mutation` 发送函数路径、参数与身份 token；
2. 适配层把请求转成 core 的 `Request`，交给 `createHttpApi()`；
3. Runtime 在事务 overlay 中执行 mutation；
4. 提交时写入文档、索引、调度任务等变更，并分配递增版本号；
5. `setCommitListener()` 通知同步层，重新执行相关订阅并推送变更；
6. HTTP 返回结果与新的版本号。

query 不写库，但会读取当前提交版本；action 可以调用外部网络，再通过
`ctx.runQuery` / `ctx.runMutation` 回到事务内。

## 为什么 Cloudflare 是两个 DO

- `VultroDO` 是唯一写入者：所有 mutation 在它内部串行执行，事务提交和版本号
  单调递增都由单实例保证。
- `VultroSyncDO` 只维护 WebSocket 连接、每个连接的 query 集合和同步版本。

数据提交后 `VultroDO` 通知 `VultroSyncDO`，避免把长连接状态和事务状态混在
同一个对象里。同步层还支持分片与区域亲和，见 Cloudflare 章节。

## 本地运行时为什么更简单

Bun / Node 没有 Durable Object，也不需要跨实例协调：

- 内核仍然使用 `D1CachedDocumentStore` 的异步写穿路径；
- 进程内 Mutex 串行化写入；
- `setCommitListener()` 直接通知同进程的 `SyncEngine`；
- 定时任务用 `setTimeout`，HTTP 与 WebSocket 由应用自己启动。

因此 Bun / Node 的代码路径与 Cloudflare 高度重合，差异只在「平台外壳」。

## 数据布局

所有运行时共用 core 的 `_vultro_*` 表与相同的文档 JSON 编码：

- Cloudflare：Miniflare / DO 管理，每个 DO 实例一个 SQLite 文件；
- Bun / Node：默认 `<dataDir>/data.sqlite`，文件字节在 `<dataDir>/blobs/`。

因为物理布局不同，DO 的 SQLite 文件不能直接复制给 Bun 使用；跨运行时迁移要走
`DeploymentSnapshot`（运行时无关 JSON），见「快照与迁移」。
