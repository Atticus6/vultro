---
title: 数据迁移
description: 本地数据布局、DeploymentSnapshot、外部 SQL 与备份策略。
---

Vultro 有三种「迁移」场景，方式不同。

## 同一运行时内备份

### Cloudflare

本地状态：

```text
.vultro/state/v3/{do,d1,r2,kv,...}
```

生产环境由 Durable Object / D1 / R2 自己持久化。备份应使用 Cloudflare 的快照
与 D1/R2 导出能力，而不是复制本地 Miniflare 目录。

### Bun / Node

```text
.vultro/
  data.sqlite
  blobs/objects/<storageId>
```

```bash
sqlite3 .vultro/data.sqlite ".backup 'backup/data.sqlite'"
cp -a .vultro/blobs backup/blobs
```

## 跨运行时迁移

使用 `DeploymentSnapshot`：

1. 在源 deployment 的 History 页创建快照并下载 JSON；
2. 在目标 deployment 的 History 页上传并恢复；
3. 或者调用 `runtime.snapshots.create()` / `restore()`。

快照包含 app 与组件的文档、文件元数据与字节，不包含绑定、环境变量或连接串。

**不要**把 Cloudflare DO 的 SQLite 文件直接复制给 Bun / Node：物理布局不同，
表名与文件位置也不一样。

## 迁移到外部 SQL

生产环境希望多个实例共享数据时，可以把文档存储迁到：

- Cloudflare D1 / 分片 D1；
- Hyperdrive / Postgres；
- MySQL / TiDB。

步骤：

1. 在目标环境创建数据库与绑定；
2. 修改 `vultro.config.ts` 的 `docstore`；
3. 用快照把数据恢复到新 deployment；
4. 验证索引、搜索、向量与调度任务；
5. 切换流量。

外部 docstore 的驱动由应用注入，`pg` / `mysql2` 不放进 `@vultro/runtime-cf`。

## 迁移检查清单

- [ ] schema 与目标一致，新增字段可接受旧数据；
- [ ] 组件已经 mount；
- [ ] 文件字节能读到（R2 / S3 / 本地磁盘）；
- [ ] JWT issuer / audience 与目标环境一致；
- [ ] admin token 已配置；
- [ ] 同步 shard / 区域配置与客户端兼容；
- [ ] 计划任务与 cron 已恢复；
- [ ] usage limits 不会误伤迁移后的调用。

## 回滚

迁移前先创建快照。回滚时恢复旧快照即可；如果已经写入新数据，快照恢复是替换式
写入，会覆盖当前数据，必须在低峰期并确认影响范围。
