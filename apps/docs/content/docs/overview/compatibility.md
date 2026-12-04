---
title: 兼容性
description: 哪些 Convex 能力已经可用、哪些有明确限制，以及和 @concavejs 的关系。
---

Vultro 的目标是 **Convex API 兼容**，不是某个第三方运行时的 API 克隆。

## 已支持

| 能力                      | 状态 | 说明                                                         |
| ------------------------- | ---- | ------------------------------------------------------------ |
| query / mutation / action | ✅   | 官方客户端 E2E 覆盖                                          |
| 事务与回滚                | ✅   | 失败不留下副作用                                             |
| schema 校验               | ✅   | 写入前执行 `validateDocument`                                |
| 索引 / 排序 / 分页        | ✅   | `withIndex`、复合索引、分页游标                              |
| 全文搜索                  | ✅   | `searchIndex` / `withSearchIndex` / `search`                 |
| 向量索引                  | ✅   | `vectorIndex` / `ctx.vectorSearch`，本地 cosine 或 Vectorize |
| 实时订阅                  | ✅   | Convex 同步协议，`useQuery` 直接可用                         |
| `ctx.storage`             | ✅   | 上传 URL、元数据、内容读取、删除                             |
| `ctx.scheduler`           | ✅   | runAfter / runAt / cancel，DO alarm / 定时器                 |
| `convex/crons.ts`         | ✅   | interval / hourly / daily / weekly / monthly / cron          |
| `convex/http.ts`          | ✅   | HTTP actions，`/_http/*`                                     |
| JWT `ctx.auth`            | ✅   | JWKS 验签，HTTP 与 WebSocket 一致                            |
| Convex components         | ✅   | 独立表 / 文件 / 调度命名空间，支持嵌套                       |
| 官方 dashboard            | ✅   | `_system/frontend/*` 与 `/api/*` 兼容层                      |
| Deployment 快照           | ✅   | 导出 / 恢复文档、文件、组件数据                              |
| 自托管 Dashboard          | ✅   | `apps/dashboard-self-hosted`                                 |

## 有明确限制

- **单租户部署**：Cloudflare 两个 DO 都使用 `idFromName("global")`。要做多租户，
  需要按 deployment / tenant 生成实例名。
- **分片 mutation 非原子**：Cloudflare 的 sharded D1 按文档 ID 路由，跨 shard 的
  一次 mutation 不在同一个事务里。单 shard 内仍然原子。
- **向量搜索**：本地实现使用 cosine similarity，适合中小规模；大规模建议接
  Cloudflare Vectorize。
- **外部 SQL**：Cloudflare 支持 Hyperdrive / Postgres / MySQL。真实 MySQL 连接
  需要自己的账号与驱动验证；仓库测试里使用 fake client 覆盖 SQL 方言。
- **Worker Loader 托管模式**：这是第三方托管服务的专属能力，自托管不适用。
- **isolated UDF**：需要额外的 `UDF_WORKER` / `DATA_SERVICE` service binding，
  配置见 Cloudflare 章节。

## 和 @concavejs 的关系

Vultro **不新增任何 `@concavejs/*` 依赖**。运行时、测试包与示例应用都不 import
它。行为参考只通过阅读公开 npm 包与 Convex 官方文档完成；能力对照记录在仓库的
`docs/runtime-cf-parity.md`。

## 业务代码约定

- 继续使用 `convex/server`、`convex/values`、`convex/_generated/*`；
- 不要为了 Vultro 重命名函数或改客户端导入路径；
- 平台差异放进 `vultro.config.ts`，不要散落到业务函数里；
- 系统接口默认只对 localhost 开放，生产环境必须配置 `VULTRO_ADMIN_TOKEN`。
