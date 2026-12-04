---
title: 核心运行时
description: "@vultro/core 的职责、模块边界，以及创建运行时需要提供什么。"
---

`packages/core`（`@vultro/core`）是平台无关内核。它不 import 任何
`cloudflare:*` 模块，也不知道 Durable Object、Worker 或 Bun 的存在。

## 提供什么

```text
database.ts      文档存储、事务 overlay、索引、QueryBuilder
runtime.ts       函数执行、事务边界、ctx 注入、执行日志
schema.ts        defineSchema / defineTable 的读取与校验
sync-engine.ts   WebSocket 同步引擎
http.ts          Convex HTTP API + dashboard 兼容路由
scheduler.ts     ctx.scheduler 计划任务
crons.ts         convex/crons.ts 周期任务
auth.ts          JWT / JWKS 验签
components.ts    Convex components 命名空间
snapshots.ts     Deployment 快照导出 / 恢复
```

`ctx.storage` 的接口与默认实现位于 `@vultro/core/storage`；R2 / 本地文件夹 /
S3 分别在 `@vultro/storage-r2` / `-local` / `-s3`。每个后端声明 `name` 与可用
`runtimes`，配置不匹配时启动 / 打包阶段直接报错。

## 运行时组合

适配层最终都会调用类似这样的组合：

```ts
const runtime = createRuntime({
  schema,
  modules: {
    "messages.ts": messages,
    "http.ts": http,
    "crons.ts": crons,
  },
  components,
});
```

- `schema`：`convex/schema.ts` 的默认导出；
- `modules`：函数模块映射，key 使用 `convex/` 下的相对路径；
- `components`：由 codegen 生成的组件注册表，通常是
  隐藏目录 `node_modules/.vultro/components.manifest.json`，入口据此生成注册对象。

Cloudflare 的 `defineConfig` / Vite 插件会在编译期注入虚拟入口，应用通常不需要
手写 `createRuntime`。Bun / Node 示例也会通过生成的入口启动，只有在自定义入口
里才需要自己组合。

## 模块边界

| 目录                    | 放什么                                                           |
| ----------------------- | ---------------------------------------------------------------- |
| `packages/core`         | 事务、查询、同步、HTTP、dashboard 兼容、组件、快照               |
| `packages/runtime-cf`   | Durable Object 类、Worker 路由、RPC entrypoints、Cloudflare 绑定 |
| `packages/runtime-bun`  | `Bun.serve` handler、`Bun.SQL` 适配、本地 / S3 BlobStore         |
| `packages/runtime-node` | `node:http` + `ws` 服务器、`node:sqlite` 适配                    |
| `apps/*` / `plays/*`    | 组合与业务函数，不放可复用的运行时逻辑                           |

新增平台能力时，优先扩展 core 的 `SqlExecutor` / `D1DatabaseLike` /
`SyncEngine` 扩展点，而不是把平台代码写进 core。

## 下一步

- [函数与 ctx](/docs/core/functions)
- [Schema 与索引](/docs/core/schema)
- [文档存储与查询](/docs/core/database)
- [实时订阅](/docs/core/realtime)
