---
title: RPC 与 isolated UDF
description: defineWorker 返回的 Durable Object / RPC entrypoints，以及把 UDF 放进独立 Worker 执行。
---

大多数应用用 `vultro.config.ts` 就够了。需要自定义 Worker 入口、service binding
或 isolated 执行时，使用 `defineWorker`。

## 组合入口

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import { defineWorker } from "@vultro/runtime-cf";

const composition = defineWorker({
  schema,
  modules,
  workerEntrypointBase: WorkerEntrypoint,
});

export const {
  RuntimeDO,
  SyncDO,
  SyncCoordinatorDO,
  UdfExecutorRpc,
  DataService,
  SyncTransportRpc,
} = composition;

export default composition.worker;
```

返回的 `runtime` 清单会写进 wrangler 配置，`wrangler()` 生成绑定片段，
`requiredBindings` 列出需要的绑定。

## 各个 entrypoint

| 名称                | 作用                                    |
| ------------------- | --------------------------------------- |
| `RuntimeDO`         | 事务器、文档存储、函数执行              |
| `SyncDO`            | WebSocket 订阅与广播                    |
| `SyncCoordinatorDO` | `global-auto` 拓扑的 shard 协调         |
| `UdfExecutorRpc`    | isolated UDF 执行入口                   |
| `DataService`       | 远程文档 / storage / scheduler 数据服务 |
| `SyncTransportRpc`  | Worker 与 Sync DO 之间的通知 / 广播     |

## isolated 执行

默认 `execution: "inline"`：UDF 在 RuntimeDO 内执行，能直接访问 SQLite。

```ts
defineWorker({
  schema,
  modules,
  workerEntrypointBase: WorkerEntrypoint,
  execution: "isolated",
});
```

isolated 模式把 UDF 放到独立 Worker `UdfExecutorRpc`，通过 `DATA_SERVICE`
访问文档存储。需要声明 service binding：

```toml
[[services]]
binding = "UDF_WORKER"
service = "my-app-udf"
entrypoint = "UdfExecutorRpc"

[[services]]
binding = "DATA_SERVICE"
service = "my-app"
entrypoint = "DataService"
```

`wrangler()` 会生成对应片段。隔离执行中，本地 SQLite 写入会被拒绝，必须走
`DATA_SERVICE`；scheduler / storage 等内部服务也通过远程接口访问。

## 自定义外部 SQL

外部 Postgres / MySQL 的驱动由应用注入，避免把 `pg` / `mysql2` 打进
`@vultro/runtime-cf`：

```ts
import { Client } from "pg";

const composition = defineWorker({
  schema,
  modules,
  workerEntrypointBase: WorkerEntrypoint,
  docstore: "postgres",
  postgres: {
    createClient: (env) =>
      new Client({ connectionString: env.HYPERDRIVE.connectionString }),
  },
});
```

MySQL 使用 `mysql: { createClient }`。配置了外部 docstore 却没有注入 client 时，
DO 会直接报错。

## 什么时候需要自定义入口

- 使用 Hyperdrive / Postgres / MySQL，需要注入驱动；
- 需要 isolated 执行；
- 需要把 Vultro 嵌进已有的 Worker，而不是使用生成的入口；
- 需要自定义 RPC service 拓扑。

其余情况让 Vite 插件注入虚拟入口即可。
