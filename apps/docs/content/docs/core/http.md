---
title: HTTP API
description: Convex 客户端依赖的端点、系统接口、存储路由与错误格式。
---

Vultro 的 HTTP 层由 `createHttpApi()` 提供，Cloudflare Worker、Bun handler 与
Node server 都复用它。

## 函数调用

```text
POST /api/query
POST /api/mutation
POST /api/action
POST /api/function
POST /api/query_ts
POST /api/query_at_ts
```

请求体是 Convex 的 JSON 格式：函数路径、编码后的参数、身份 token 与客户端版本。
响应返回编码后的结果或标准错误对象。`/api/function` 的 args 是单个编码对象，
其余端点使用数组形式。

## WebSocket

```text
WS /api/<clientVersion>/sync
```

握手完成后交给 `SyncEngine`，协议见[实时订阅](/docs/core/realtime)。

## 文件

```text
POST /_storage/upload?token=...
GET  /_storage/file/:storageId
```

`ctx.storage.generateUploadUrl()` 生成一次性上传地址；上传完成后返回
`storageId`。下载地址由 `ctx.storage.getUrl()` 生成，组件文件会带
`?component=<name>`。

## 官方 Dashboard 兼容

系统接口默认只允许 localhost；非 localhost 需要
`Authorization: Convex <VULTRO_ADMIN_TOKEN>`。

| 路径                   | 用途                                                                    |
| ---------------------- | ----------------------------------------------------------------------- |
| `_system/frontend/*`   | Data / Functions / Schema / Files / Schedules / History / Logs 系统 UDF |
| `/api/shapes2`         | Data / Schema 页的生成 schema                                           |
| `/api/json_schemas`    | Settings / 集成页的组件表结构                                           |
| `/api/usage`           | 调用次数、错误、耗时、读写文档统计                                      |
| `/api/app_metrics/*`   | 日志流、延迟、并发、调度延迟等指标                                      |
| `/api/check_admin_key` | dashboard 的 admin key 校验                                             |
| `/api/settings/*`      | usage limits、log streams 等设置接口                                    |

写操作（`addDocument` / `patchDocumentsFields` / `replaceDocument` /
`deleteDocuments` / `clearTablePage`）会走真实事务与 schema 校验，并通知
WebSocket 订阅者。

## 路由前缀

`vultro.config.ts` 的 `prefix`（例如 `/v1`）会同时影响：

- 客户端请求的 API 路径；
- `ctx.storage.getUrl()` / `generateUploadUrl()` 返回的地址；
- Worker / Bun / Node 的请求转发。

内核始终看到去掉前缀后的 `/api/...`，所以业务函数不需要知道 prefix。

## 错误格式

参数校验失败、函数抛错、未登录、internal 函数被公开调用等都会返回 Convex
兼容的错误对象，包含 `errorMessage`、`errorData` 等字段，而不是纯文本 500。
