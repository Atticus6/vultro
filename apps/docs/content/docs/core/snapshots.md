---
title: 快照与恢复
description: DeploymentSnapshot 的格式、创建、下载、恢复，以及跨运行时迁移的边界。
---

`DeploymentSnapshot` 是运行时无关的 JSON（`format: "vultro-snapshot"`，
`version: 1`），包含 app 与组件的表数据、文件元数据和文件内容。

## 能迁移什么

- 文档数据；
- 组件数据（按 `parent.child` 路径）；
- 文件元数据与字节；
- deployment 版本号与创建时间。

不包含：Cloudflare 绑定、环境变量、admin token、外部服务连接串。这些属于部署
配置，应该由目标环境自己提供。

## 创建与下载

Runtime 持有 `snapshots` 服务：

```ts
const summary = await runtime.snapshots.create("before-upgrade");
const list = runtime.snapshots.list();
const raw = runtime.snapshots.raw(summary.id);
```

- `create` 会持久化到 `_vultro_snapshots`，并保留最近若干个；
- `export` 只生成对象，不落库；
- `raw` 返回 JSON 字符串，用于下载。

官方 dashboard 的 History 页也通过系统 UDF 提供创建 / 下载 / 恢复。

## 恢复

```ts
await runtime.snapshots.restore(summary.id);
```

也可以直接传 JSON：

```ts
await runtime.snapshots.restore(snapshotObject);
```

恢复流程：

1. 校验快照结构；
2. 校验所有组件已经 mount、所有表存在于当前 schema；
3. 在一个事务里恢复 app 表；
4. 恢复每个组件的表与文件；
5. 替换 app 文件；
6. 返回表、文档、组件和文件数量。

任何前置校验失败都会在写入前报错，避免恢复一半。

## 跨运行时迁移

推荐流程：

```bash
# 源运行时导出
# 在 dashboard History 页下载 JSON，或调用 runtime.snapshots.raw()

# 目标运行时恢复
# dashboard History 页上传，或 runtime.snapshots.restore(json)
```

因为快照是 JSON，Cloudflare、Bun、Node 之间可以互相迁移。**不要**直接复制
Cloudflare DO 的 SQLite 文件给 Bun：物理布局不同，表名与文件位置也不一样。

## 注意事项

- 恢复是替换式写入，不是合并；
- 当前 schema 必须能接受快照里的文档，否则恢复失败；
- 组件必须先 mount 才能恢复它的数据；
- 大快照会占用内存，生产环境建议在低峰期操作并先备份当前数据。
