---
title: 实时订阅
description: Convex 同步协议、提交版本、WebSocket 路径与分片；为什么 useQuery 能直接工作。
---

Vultro 实现 Convex 的同步协议，官方 `convex/react` 的 `useQuery` 不需要任何
适配层。

## 连接路径

客户端固定连接：

```text
WS /api/<clientVersion>/sync
```

适配层只负责完成 WebSocket 握手，然后把消息交给 core 的 `SyncEngine`：

- Cloudflare：`WebSocketPair`，按 shard 转发到 `VultroSyncDO`；
- Bun：`server.upgrade()`；
- Node：`ws` 的 `WebSocketServer`。

## 一次订阅的生命周期

1. 客户端发送 `ModifyQuerySet`，告诉服务端要订阅哪些 query；
2. 服务端执行 query，返回当前结果与版本号；
3. 任意 mutation 提交后，版本号递增；
4. `setCommitListener()` 通知同步层；
5. 同步层重新执行相关 query，只把变化的 `Transition` 推给客户端；
6. 客户端更新缓存，`useQuery` 返回新值。

提交版本由唯一写入者分配。Cloudflare 是 `VultroDO`，Bun / Node 是进程内
Runtime，因此版本号在单个 deployment 内单调递增。

## 乐观更新

乐观更新发生在客户端：`useMutation` 先写入本地缓存，再等服务端确认或回滚。
Vultro 只需要保证 mutation 的返回值、错误格式和最终 `Transition` 与 Convex
一致。

## 分片与区域

Cloudflare 可以配置：

```ts
sync: {
  shards: 4,
  regions: "enam,weur,apac,eeur",
},
```

- 每个 shard 是独立的 `VultroSyncDO`；
- 客户端按 `?shard=` 或哈希选择 shard；
- 提交版本会 fan-out 到所有 shard，避免订阅落在不同 shard 时看到旧数据；
- `region` 作为 DO `locationHint`，让连接靠近用户。

Bun / Node 是单进程，天然等价于一个 shard，不需要这套拓扑。

## 断线与重连

客户端重连后会重新发送当前 query 集合；服务端返回完整快照和最新版本，而不是
只补发断线期间的增量，因此不需要在服务端保存每个连接的历史。
