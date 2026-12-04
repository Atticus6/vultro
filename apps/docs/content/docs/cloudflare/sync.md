---
title: 同步分片
description: VULTRO_SYNC_SHARDS / REGIONS、SyncCoordinatorDO、提交版本 fan-out 与区域亲和。
---

Cloudflare 的 WebSocket 连接不经过 `VultroDO`，而是由 `VultroSyncDO` 管理。
当连接数变多时，可以按 shard 拆分。

## 配置

```ts
cloudflare: {
  sync: {
    shards: 4,
    regions: "enam,weur,apac,eeur",
  },
}
```

生成：

```text
VULTRO_SYNC_SHARDS=4
VULTRO_SYNC_REGIONS=enam,weur,apac,eeur
```

- 每个 shard 是独立的 `VultroSyncDO`；
- 客户端按 `?shard=` 或哈希选择 shard；
- `region` 作为 DO `locationHint`，让连接靠近用户；
- 提交版本会 fan-out 到所有 shard。

## 为什么需要 fan-out

订阅可能落在任意 shard，而写入只发生在 `VultroDO`。如果只通知一个 shard，
其他 shard 上的客户端会停在旧版本。因此每次提交后，运行时把新版本通知所有
shard，让它们重新执行各自连接的 query。

## global-auto 拓扑

```ts
sync: {
  topology: "global-auto",
  shardsPerRegion: 2,
  targetConnectionsPerShard: 500,
  countryMap: { CN: "apac" },
  defaultRegion: "enam",
}
```

`global-auto` 需要 `SyncCoordinatorDO` 与 shard-map KV，由 `defineWorker` 自动
声明。Coordinator 根据连接来源与容量选择合适的 shard；`single` 是默认值，
适合小规模部署。

## 健康检查

Worker 暴露：

```text
GET /_sync/health
```

返回各 shard 的健康状态。路由会带上 `x-vultro-sync-shard` /
`x-vultro-sync-region`，便于排查连接落点。

## 限制

- shard 数量变更需要重新部署并让客户端重连；
- fan-out 是异步通知，不参与写入事务的原子性；
- Bun / Node 是单进程，不需要分片配置；
- 不要把 shard 当作数据分片：文档存储的分片由 `docstore: "sharded"` 单独控制。
