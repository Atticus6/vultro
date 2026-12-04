---
title: Cloudflare
description: 在 Worker + Durable Objects 上运行 Vultro：两个 DO 的分工、本地开发与部署。
---

Cloudflare 是 Vultro 最初的运行目标：`VultroDO` 负责串行事务，`VultroSyncDO`
负责 WebSocket 订阅，Worker 只做路由。

## 结构

```text
浏览器 / Convex 客户端
      │
      ├── POST /api/query|mutation|action ──► Worker ──► VultroDO
      │
      └── WS /api/<version>/sync ──────────► Worker ──► VultroSyncDO
                                                         │
                                                         └── 内部 query 调用 VultroDO
```

- `VultroDO`：唯一写入者，持有文档存储、Runtime、调度任务与文件服务；
- `VultroSyncDO`：维护连接、每个连接的 query 集合和同步版本；
- Worker：剥离 `prefix`、转发 API / WebSocket、托管前端静态资源。

## 快速开始

```bash
cd plays/play-cloudflare
bun run dev
```

打开 <http://localhost:8787>。本地数据在：

```text
.vultro/state/v3/{do,d1,r2,kv,...}
```

由 `vultro()` 内部把 Cloudflare 插件默认的 `.wrangler/state` 重定向到
`.vultro/state`；不再使用 `.wrangler/state` 存放数据。

## 配置

`vultro.config.ts` 声明运行时、共享 `convex/` 目录与 Cloudflare 绑定：

```ts
import { defineConfig } from "@vultro/core/config";

export default defineConfig({
  convexDir: "convex",
  runtime: "cloudflare",
  prefix: "/v1",
  cloudflare: {
    docstore: "sqlite",
    worker: {
      name: "my-app",
      compatibilityDate: "2026-11-23",
      assets: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
      },
    },
    r2: { name: "my-app-storage" },
    sync: { shards: 4, regions: "enam,weur,apac,eeur" },
  },
});
```

`@vultro/vite-plugin` 会读取这份配置，生成虚拟 Worker 入口，并把 wrangler 配置
写到构建产物里：

```text
dist/<app>/wrangler.json
.wrangler/deploy/config.json
```

应用不需要手写 `src/index.ts` 模板。

## 构建与部署

```bash
cd plays/play-cloudflare
bun run build
bunx wrangler deploy
```

`accountId` 可以写进配置，也可以让 wrangler 读取
`CLOUDFLARE_ACCOUNT_ID` 环境变量。**连接串、admin token、Cloudflare token 不要
写进 wrangler vars 或代码**，用 `.dev.vars` / `wrangler secret put`。

## 继续阅读

- [配置项](/docs/cloudflare/config)
- [文档存储后端](/docs/cloudflare/docstore)
- [同步分片](/docs/cloudflare/sync)
- [RPC 与 isolated UDF](/docs/cloudflare/rpc)
