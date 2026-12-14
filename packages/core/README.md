# @vultro/core

Convex 兼容的后端内核，平台无关。依赖注入的三个接口：

- `SqlDatabase`：异步 SQL（只要求 SQLite 方言），例如 Nitro 的 `useDatabase()`；
- `KeyValueStore`：文件字节与 token，例如 `useKV()`；
- `SyncSocket`：WebSocket 连接只需要 `send` / `close`。

## 目录

| 文件                      | 职责                                                              |
| ------------------------- | ----------------------------------------------------------------- |
| `schema.ts`               | `defineSchema` / `defineTable`，兼容官方 `convex/server` 返回结构 |
| `functions.ts`            | `query` / `mutation` / `action` 与 internal 变体                  |
| `store.ts`                | 文档存储（SQL，`_convex_documents` / `_convex_meta`）             |
| `database.ts`             | `ctx.db`：查询构建器、索引、过滤器、写入器                        |
| `context.ts`              | `ctx` 组装、KV 文件存储、scheduler 接口                           |
| `engine.ts`               | 函数注册表、执行、版本、提交广播                                  |
| `http.ts`                 | Convex HTTP API（`/api/*`、`/_storage/*`、`/health`）             |
| `sync.ts` / `protocol.ts` | WebSocket 同步协议                                                |
| `values.ts`               | 复用官方 `convex/values` 的线格式 / 错误序列化                    |

## 用法

```ts
import { createHttpHandler, Engine, SyncEngine } from "@vultro/core";

const engine = await Engine.create({ database, kv, schema, modules });
const http = createHttpHandler(engine);
const sync = new SyncEngine({ engine });
```

## 事务与版本

- 每次 mutation 串行执行，读取「存储 + 本次未提交写入」的合并视图；
- 提交时写入文档并把 `version` 递增为 `max(Date.now(), version + 1)`；
- 提交成功后触发 `onCommit`，同步引擎据此重算所有订阅。

SQLite 支持交互事务时使用 `BEGIN IMMEDIATE / COMMIT / ROLLBACK`；D1 等不支持
交互事务的驱动退化为顺序写入（由单写者队列保证实例内不并发）。
