---
title: 配置项
description: vultro.config.ts 中 Cloudflare 相关的 worker、绑定、R2/D1、同步与变量字段。
---

`defineConfig` 只是恒等函数，负责类型提示；真正的默认值、路径归一化和 wrangler
生成由 `resolveVultroConfig()` 与 Vite 插件完成。

```ts
import { defineConfig } from "@vultro/core/config";

export default defineConfig({
  convexDir: "convex",
  runtime: "cloudflare",
  prefix: "/v1",
  cloudflare: {
    accountId: "your-account-id",
    docstore: "sqlite",
    worker: {
      name: "my-app",
      compatibilityDate: "2026-11-23",
      compatibilityFlags: ["nodejs_compat"],
      assets: { not_found_handling: "single-page-application" },
      placement: { mode: "smart" },
    },
    r2: { name: "my-app-storage" },
    d1: { name: "my-app", databaseId: "..." },
    sync: { shards: 4, regions: "enam,weur,apac,eeur" },
    vectorize: { index: "my-index" },
    env: { FEATURE_FLAG: "on" },
  },
});
```

## 公共字段

| 字段        | 说明                                       |
| ----------- | ------------------------------------------ |
| `root`      | 项目根目录，默认 `process.cwd()`           |
| `convexDir` | `convex/` 相对 root 的路径，默认 `convex`  |
| `runtime`   | `cloudflare` / `bun` / `node`，默认 `node` |
| `prefix`    | API 路由前缀，例如 `/v1`                   |
| `entry`     | 自定义入口文件；省略时使用虚拟入口         |

## Cloudflare 字段

### worker

`name`、`compatibilityDate` 必填；`assets`、`placement`、`triggers`、`limits`、
`observability` 等字段原样透传给 wrangler。`nodejs_compat` 会自动加上。

### storage（文件存储）

每种文件存储后端一个包，按需 import：

```ts
import { r2Storage } from "@vultro/storage-r2";
// import { s3Storage } from "@vultro/storage-s3";

cloudflare: {
  storage: r2Storage(),
  // ...
}
```

省略时 CF 默认使用 R2（未绑定 R2 则回退 DO SQLite base64）；Bun / Node 默认
使用 `<dataDir>/blobs`。`@vultro/storage-local` 依赖 `node:fs`，不能用于 Worker。

### docStore（文档存储）

每种文档存储后端一个包：

```ts
import { pgStore } from "@vultro/docstore-postgres";
// import { d1Store } from "@vultro/docstore-d1";
// import { sqliteStore } from "@vultro/docstore-sqlite";

cloudflare: {
  docStore: pgStore(),
}
```

每个包的主入口只包含选择器（name / runtimes / 选项），真正的 `create()` 在
`./runtime` 子路径；生成的入口会同时加载两者。`docStore` 与下面的 `docstore`
字符串二选一。

### docstore 字符串

- `sqlite`（默认）：文档存在 Durable Object SQLite；
- `d1`：文档直连 D1，需要 `d1`；
- `sharded`：多 D1 shard，需要 `d1.shards > 0`；
- `mysql`：外部 MySQL / TiDB，需要 `mysql` secret。

详见[文档存储后端](/docs/cloudflare/docstore)。

### r2

文件内容存储。传字符串等价于 `{ name }`；传 `false` 关闭。

### d1

```ts
d1: {
  name: "my-app",
  shards: 4,
  shardNames: ["my-app-0", "my-app-1", "my-app-2", "my-app-3"],
  databaseId: "...",
}
```

`databaseId` 用于生成部署用 wrangler 配置；本地开发可以使用占位值。

### mysql

只声明 secret 变量名，**不写连接串**：

```ts
mysql: { urlVar: "VULTRO_MYSQL_URL" },
```

连接串由 `wrangler secret put VULTRO_MYSQL_URL` 注入。外部 Postgres 不再内置
Postgres 绑定：在 `vultro.config.ts` 使用 `docStore: pgStore()`，并在自定义
Worker 入口注入 `pg` client。

### sync

```ts
sync: {
  shards: 4,
  regions: "enam,weur,apac,eeur",
  topology: "global-auto",
}
```

写入 `VULTRO_SYNC_SHARDS` / `VULTRO_SYNC_REGIONS`，详见[同步分片](/docs/cloudflare/sync)。

### vectorize

```ts
vectorize: { index: "my-index", binding: "VECTORIZE" }
```

声明 Vectorize 索引；省略或 `false` 表示不使用外部向量后端。

### env

只放非敏感变量。admin token、数据库密码、Cloudflare API token 一律用 secret。

## 生成产物

Vite 插件会：

1. 把 wrangler 配置合并上 `run_worker_first` 路由；
2. 写到 `node_modules/.vultro/vultro-wrangler.jsonc`；
3. 设置 `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`，供 Cloudflare 插件读取；
4. 构建后输出 `dist/<app>/wrangler.json` 与 `.wrangler/deploy/config.json`。

隐藏配置文件放在项目根目录，是为了让 Cloudflare 插件仍能找到根目录的
`.dev.vars`。
