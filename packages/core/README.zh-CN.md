# @vultro/core

[English](README.md)

Convex 兼容的后端内核，负责执行已注册的函数、用 SQLite 存储文档，并提供 HTTP 和 WebSocket 同步协议。一般通过 [CLI](../cli/README.zh-CN.md)、[Nitro 模块](../nitro/README.zh-CN.md)或[测试工具](../test/README.zh-CN.md)使用。

## 集成

自定义宿主提供 SQLite 的 `SqlDatabase` 适配器、存储数据的 `KeyValueStore`，并将每个 WebSocket 连接适配为 `SyncSocket`（`send` 和 `close`）。宿主把 HTTP 处理器和同步引擎接入自己的服务生命周期。

```ts
import { createHttpHandler, Engine, SyncEngine } from "@vultro/core";

const engine = await Engine.create({ database, kv, schema, modules });
const http = createHttpHandler(engine);
const sync = new SyncEngine({ engine });
```

其中 `schema` 是项目的 Convex schema，`modules` 是函数模块注册表，`database` 和 `kv` 由宿主提供。HTTP 路由包括 `/api/*`、`/_http/*`、`/_storage/*` 和 `/health`；实时同步使用 `/api/:version/sync`。配置的挂载前缀同时应用于两者。Convex Auth 的可选接入方式见 [Demo 配置](../../plays/demo/README.zh-CN.md)。

| 导出路径                | 用途                                               |
| ----------------------- | -------------------------------------------------- |
| `@vultro/core`          | 引擎、平台适配接口、schema 和函数助手、HTTP 与同步 |
| `@vultro/core/config`   | 构建期配置和依赖版本探测                           |
| `@vultro/core/server`   | 服务端函数和 schema 助手                           |
| `@vultro/core/protocol` | 同步协议类型和消息帧                               |

## 持久化

同一个引擎内的 mutation 串行执行，并能读取本次尚未提交的写入。对支持事务的 SQLite 适配器，文档写入与版本一起提交。成功提交后，WebSocket 同步层会重新计算受变更影响的订阅。每个本地 SQLite 文件应由一个运行实例使用。

在仓库根目录运行 `bun run --filter @vultro/core test`。
