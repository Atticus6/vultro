# @vultro/core

一个运行在 Cloudflare Durable Objects 上的 **Convex 兼容后端运行时**。

- 用户函数写法与 Convex 一致：`query` / `mutation` / `action` + `ctx.db`；
- 官方 `convex` 客户端可直接连接：HTTP API + WebSocket 实时订阅；
- 内置本地 Dashboard（`/_dashboard`），可浏览表、运行函数、查看 Schema 和日志；
- 核心代码全部在本包内；
- **不依赖任何 `@concavejs/*` 包**（只复用官方 `convex/values` 的校验器与线格式）。

## 架构

```text
┌──────────────────────────────┐
│  浏览器 / Convex 客户端        │
│  ConvexHttpClient / ConvexClient │
└──────────────┬───────────────┘
               │  HTTP /api/query|mutation|action
               │  WebSocket /api/<version>/sync
┌──────────────▼───────────────┐
│           Worker             │
│  API      -> VultroDO        │
│  sync     -> VultroSyncDO    │
│  dashboard-> VultroDO        │
└───────┬───────────────┬──────┘
        │               │
┌───────▼────────┐  ┌───▼──────────────┐
│   VultroDO     │  │  VultroSyncDO     │
│ 事务 + 文档存储 │  │ WebSocket 订阅    │
│ 函数执行器      │◄─┤ 广播 Transition   │
│ Dashboard API  │  └──────────────────┘
└───────┬────────┘
        │
┌───────▼────────────────────────┐
│ Durable Object SQLite           │
│ _vultro_documents / _index_*    │
└────────────────────────────────┘
```

### 为什么是两个 DO？

- `VultroDO` 是**唯一写入者**。所有 mutation 都在它内部串行执行并按提交时间戳落库，
  等价于 Convex 的事务器；这样可以保证原子提交和版本号单调。
- `VultroSyncDO` 专门维护 WebSocket 连接、每个连接的 query 集合和同步版本。
  数据提交后 `VultroDO` 通知它重跑订阅，避免把长连接状态和事务状态混在一起。
- 两个 DO 都使用 `idFromName("global")`。当前是单租户 play 应用；要扩展成
  多租户时，可以按 deployment / tenant 生成实例名。

## 目录

```text
packages/core/src
├── id-codec.ts        Convex 兼容的文档 ID
├── values.ts          Convex 值编码 / 排序 / 参数校验 / 错误序列化
├── schema.ts          读取 defineSchema/defineTable 的结果
├── sql.ts             DO SQLite 与测试环境的最小 SQL 抽象
├── database.ts        文档存储、事务 overlay、索引、QueryBuilder
├── functions.ts       query / mutation / action 构建器
├── registry.ts        函数路径注册 + api/internal 代理
├── runtime.ts         函数执行、事务边界、ctx 注入、执行日志
├── sync-protocol.ts   Convex 同步协议类型与 u64 编解码
├── http.ts            Convex HTTP API + dashboard 路由
├── dashboard.ts       本地 Dashboard 页面与 API（/_dashboard）
├── durable-objects.ts VultroDO / VultroSyncDO
├── worker.ts          Worker 路由与静态资源兜底页
└── index.ts           公共导出
```

## 本地 Dashboard

启动 dev server 后访问：

```text
http://localhost:8787/_dashboard
```

Dashboard 提供：

- **表**：浏览所有表、按字段搜索、分页；点击 `_id` 编辑 JSON，支持新增、修改、删除、清空表；
- **函数**：运行 query / mutation / action（包括 internal 函数），实时查看结果与错误；
- **Schema**：表号、字段校验器、索引（含虚拟索引）；
- **日志**：最近 500 条函数执行元数据（路径、类型、耗时、成功/失败、版本号）；
- **分析**：文档总数、表数量、函数数量、日志数量；
- **计划任务 / 存储 / 组件**：当前运行时未实现对应能力，保留占位视图。

Dashboard 内的表编辑会走与 mutation 相同的事务和 schema 校验，并同步通知
WebSocket 订阅者。

### 安全

Dashboard 默认只对 **localhost** 开放，且拥有完整读写权限：

- 非 localhost 请求默认没有数据权限；
- 设置 Worker secret `VULTRO_ADMIN_TOKEN` 后，dashboard API 需要 admin key；
  Dashboard 登录框会把 key 存在 `sessionStorage`，通过 `x-vultro-admin-key` 发送；
- 设置 `VULTRO_DASHBOARD_READ_ONLY=true` 后，禁止写表、清空表以及运行
  mutation / action（query 仍可运行）；
- 设置 `VULTRO_DASHBOARD=false` 可完全关闭 Dashboard。

> Dashboard 是开发工具，不是面向终端用户的管理后台。生产环境请设置
> `VULTRO_ADMIN_TOKEN`，或直接关闭 Dashboard。

### 直接使用 DashboardService

```ts
import { DashboardService } from "@vultro/core";

const dashboard = new DashboardService(runtime, {
  adminToken: env.VULTRO_ADMIN_TOKEN,
  readOnly: env.VULTRO_DASHBOARD_READ_ONLY === "true",
});
const response = await dashboard.handle(request);
```

## 使用方式

```ts
// convex/schema.ts
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({ body: v.string() }).index("by_body", ["body"]),
});
```

```ts
// convex/messages.ts
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => ctx.db.insert("messages", { body: args.body }),
});

export const list = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").order("desc").take(50),
});
```

```ts
// src/index.ts
import { createRuntime } from "@vultro/core";
import schema from "../convex/schema";
import * as messages from "../convex/messages";

const runtime = createRuntime({ schema, modules: { messages } });

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
export default runtime.worker;
```

Durable Object 绑定（`cf` 配置）：

```ts
exports: {
  VultroDO: exports.durableObject({ storage: "sqlite" }),
  VultroSyncDO: exports.durableObject({ storage: "sqlite" }),
},
env: {
  VULTRO_DO: bindings.durableObject({ worker: "play", exportName: "VultroDO" }),
  VULTRO_SYNC_DO: bindings.durableObject({ worker: "play", exportName: "VultroSyncDO" }),
},
```

## 兼容性

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| `query` / `mutation` / `action` | ✅ | 与 Convex 相同的函数描述与执行上下文 |
| `internalQuery` / `internalMutation` / `internalAction` | ✅ | 公开 HTTP / WS 拒绝内部函数 |
| `ctx.db.get` / `query` / `insert` / `patch` / `replace` / `delete` | ✅ | 支持新旧两种 `get/patch/...` 调用签名 |
| `withIndex` / `order` / `filter` / `take` / `collect` / `first` / `unique` / `paginate` | ✅ | 复合索引、范围条件、分页游标 |
| `ctx.runQuery` / `ctx.runMutation` | ✅ | mutation 内共享事务；action 内独立事务 |
| Convex HTTP API | ✅ | 官方 `ConvexHttpClient` 可直接使用 |
| `convex/react` | ✅ | `useQuery` / `useMutation` / `ConvexProvider` / 乐观更新 |
| WebSocket 实时同步 | ✅ | 官方 `ConvexClient` / `ConvexReactClient` 的订阅、mutation、action |
| 本地 Dashboard | ✅ | `/_dashboard`，表浏览/编辑、函数运行、Schema、日志、分析 |
| `ctx.auth.getUserIdentity` | ⚠️ | 当前返回 `null`，未实现 JWT 验签 |
| `ctx.scheduler` | ⚠️ | 未实现（Dashboard 计划任务视图为空） |
| `ctx.storage` | ⚠️ | 未实现（Dashboard 存储视图为空） |
| `httpRouter` / `httpAction` | ⚠️ | 构建器存在，但 HTTP 路由层未实现 |
| 全文搜索 / 向量索引 | ❌ | 未实现 |

> 安全提示：同步协议的 `handleAuthenticate` 只按 Convex 同步协议确认身份版本，
> **不校验 JWT 签名**。生产环境必须接入 JWKS 校验后再信任任何身份信息。

## 设计取舍

- **写入串行化**：`VultroDO` 用一把异步互斥锁串行执行所有数据库任务。
  Durable Object 本身是单线程的，但用户函数里的 `await` 会让多个事务交错；
  串行化用一点吞吐换取简单、可靠的事务语义，不需要在单 DO 上做 OCC 重试。
- **订阅全量重跑**：一次提交后，`VultroSyncDO` 会重新执行每个连接的所有 query，
  再把结果推给客户端。实现简单、语义正确；后续可以基于读集合或文档级
  invalidation 做增量刷新。
- **单实例**：`VultroDO` 与 `VultroSyncDO` 都使用 `idFromName("global")`。
  这是单租户 play 应用的取舍；多租户场景应按 deployment 生成实例名，
  并考虑 SyncDO 分片。
- **无历史快照**：`/api/query_at_ts` 目前忽略时间戳，总是读取最新提交。
- **Dashboard 日志在内存中**：只保留当前 Durable Object 实例最近 500 条执行元数据；
  用户函数的 `console.*` 输出进入 Worker 日志，不在 Dashboard 中捕获。

## 测试

```bash
# 在仓库根目录运行：核心 + 测试包 + play 业务函数共 72 个 bun:test 用例
bun test
bun run typecheck

# 只跑核心测试
cd packages/core && bun test
```

端到端（需要先启动 play 的 dev server）：

```bash
cd apps/play
cf dev --port 8787
bun scripts/e2e.ts
```

e2e 脚本使用官方 `convex` 客户端验证 HTTP + WebSocket、action、internal 隔离、
参数校验和 Todo CRUD。

## 保证 0 concavejs 依赖

```bash
# 1. 源码里没有任何 import
grep -rn "from \"@concavejs\|from '@concavejs" packages apps \
  --include='*.ts' --include='*.js' | grep -v node_modules
# 无输出

# 2. 依赖清单与锁文件里也没有
grep -rn '"@concavejs' packages apps --include='package.json' | grep -v node_modules
# 无输出
grep -c "@concavejs" bun.lock
# 0
```
