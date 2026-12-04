---
title: 文档存储后端
description: DO SQLite、D1、分片 D1、Postgres 与 MySQL 的配置、取舍和限制。
---

Cloudflare 支持五类文档存储。默认是 DO SQLite，零配置即可运行。

## DO SQLite（默认）

```ts
cloudflare: {
  docstore: "sqlite",
  worker: { name: "my-app", compatibilityDate: "2026-11-23" },
}
```

- 文档、scheduler、cron、文件元数据都在 `VultroDO` 的 SQLite；
- 单实例串行事务，原子性最好；
- 适合大多数自托管应用。

## D1

```ts
cloudflare: {
  docstore: "d1",
  d1: { name: "my-app", databaseId: "..." },
  worker: { name: "my-app", compatibilityDate: "2026-11-23" },
}
```

- 文档直连 D1，使用内存读缓存 + 异步批量写；
- 不再写穿 deployment 快照；
- scheduler / storage 仍使用 DO SQLite；
- 写入延迟与 D1 一致，跨请求可见性由运行时保证。

## 分片 D1

```ts
cloudflare: {
  docstore: "sharded",
  d1: {
    name: "my-app",
    shards: 4,
    shardNames: ["my-app-0", "my-app-1", "my-app-2", "my-app-3"],
  },
}
```

- 按文档 ID 哈希路由到不同 shard；
- scan / search / vector 会跨 shard 合并；
- **跨 shard mutation 不是原子事务**，单 shard 内仍然原子；
- 适合文档量很大、能接受跨 shard 非原子的场景。

## Postgres

```ts
import { pgStore } from "@vultro/docstore-postgres";

cloudflare: {
  docStore: pgStore(),
  worker: { name: "my-app", compatibilityDate: "2026-11-23" },
}
```

驱动由应用选择；使用外部 Postgres 时需要自定义 Worker 入口并注入 client：

```ts
import { Client } from "pg";
import { createRuntime } from "@vultro/runtime-cf";

const runtime = createRuntime({
  schema,
  modules,
  docstore: "postgres",
  postgres: {
    createClient: (env) => new Client({ connectionString: env.POSTGRES_URL }),
  },
});
```

`pg` 只装在 `@vultro/docstore-postgres`，运行时包不再依赖它，也不内置
Postgres 绑定。

## MySQL / TiDB

```ts
import { mysqlStore } from "@vultro/docstore-mysql";

cloudflare: {
  docStore: mysqlStore(),
  mysql: { urlVar: "VULTRO_MYSQL_URL" },
}
```

自定义入口注入 `mysql2` client：

```ts
import { createPool } from "mysql2/promise";

const runtime = createRuntime({
  schema,
  modules,
  docstore: "mysql",
  mysql: {
    createClient: () => createPool({ uri: env.VULTRO_MYSQL_URL }) as never,
  },
});
```

连接串绝不能写进 wrangler vars 或代码。

## 选择建议

| 场景                              | 建议        |
| --------------------------------- | ----------- |
| 默认、单 deployment               | DO SQLite   |
| 已有 D1、希望文档集中             | D1          |
| 超大数据量、可接受跨 shard 非原子 | 分片 D1     |
| 已有 Neon / Postgres              | `pgStore()` |
| 已有 TiDB / MySQL                 | MySQL       |

配置了外部 docstore 却没注入 client 时，DO 会直接报错，不会静默回退到 SQLite。
