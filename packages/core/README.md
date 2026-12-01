# @vultro/core

一个运行在 Cloudflare Durable Objects 上的 **Convex 兼容后端运行时**。

- 用户函数写法与 Convex 一致：`query` / `mutation` / `action` + `ctx.db`；
- 官方 `convex` 客户端可直接连接：HTTP API + WebSocket 实时订阅；
- 支持 `ctx.storage` 文件存储与 `ctx.scheduler` 计划任务（runAfter / runAt / cancel）；
- 提供 embedded dashboard API（`/_dashboard/api/*`），配合纯前端 `apps/dashboard-embedded` 浏览表、运行函数、查看 Schema、日志、文件和计划任务；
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
│ 事务缓存 / _vultro_documents    │
└──────────────┬─────────────────┘
               │ 异步写穿 / 冷启动恢复
     ┌─────────▼──────────┐   ┌──────────────────┐
     │ D1 deployment 快照 │   │ R2 文件内容        │
     │ _vultro_deployment │   │ objects/<id>      │
     └────────────────────┘   └──────────────────┘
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
├── d1.ts              D1 deployment 快照持久化（写穿 + 冷启动恢复）
├── database.ts        文档存储、事务 overlay、索引、QueryBuilder
├── functions.ts       query / mutation / action 构建器
├── registry.ts        函数路径注册 + api/internal 代理
├── runtime.ts         函数执行、事务边界、ctx 注入、执行日志
├── sync-protocol.ts   Convex 同步协议类型与 u64 编解码
├── sync-topology.ts   SyncDO 分片选择 / shard 命名 / 版本 fan-out 工具
├── http.ts            Convex HTTP API + dashboard 路由
├── dashboard.ts       embedded dashboard API（/_dashboard/api/*，支持 CORS）
├── storage.ts         ctx.storage 文件存储（SQLite / R2 + 一次性上传 URL）
├── scheduler.ts       ctx.scheduler 计划任务存储与状态流转
├── crons.ts           convex/crons.ts 周期任务与下一执行时间计算
├── components.ts      Convex components（独立 schema/表/函数命名空间）
├── snapshots.ts       Deployment 快照导出 / 恢复（文档 + 文件）
├── durable-objects.ts VultroDO / VultroSyncDO
├── worker.ts          Worker 路由与静态资源兜底页
└── index.ts           公共导出
```

## Embedded Dashboard API

Dashboard 只有一个页面：纯前端应用
[`apps/dashboard-embedded`](../../apps/dashboard-embedded)。`packages/core`
不再返回 `/_dashboard` HTML，也不再提供本地页面，只保留 API：

```text
GET  /_dashboard/api/*      控制台 API（支持 CORS / 预检）
POST /_dashboard/api/*      表编辑、运行函数、清空日志
```

本地开发：

```bash
bun run dev:dashboard   # apps/dashboard-embedded，默认 http://localhost:5174
# 打开 http://localhost:5174/data?deploymentUrl=http://localhost:8787
```

这个前端与 Convex 官方的
<https://dashboard-embedded.convex.dev/> 使用同一套嵌入协议：iframe 发送
`dashboard-credentials-request`，宿主回复 `dashboard-credentials`
（`adminKey` / `deploymentUrl` / `deploymentName` / `visiblePages`），因此同一套
宿主集成代码可以指向任意一个页面。

Dashboard 页面提供：

- **表**：浏览所有表、按字段搜索、分页；编辑 JSON，支持新增、修改、删除、清空表；
- **函数**：运行 query / mutation / action（包括 internal 函数），实时查看结果与错误；
- **Schema**：表号、字段校验器、索引（含虚拟索引）、搜索索引（`searchIndex()`）；
- **日志**：最近 500 条函数执行记录（路径、类型、耗时、成功/失败、版本号、
  `console.*` 结构化日志行、usageStats）；
- **文件**：`ctx.storage` 文件上传、预览、下载、删除（可配置 R2 内容后端）；
- **计划任务**：`ctx.scheduler` 任务列表、取消、立即执行 + `crons.ts` 周期任务；
- **历史 / 快照**：文档级变更历史 + Deployment 快照（创建、下载、恢复、上传导入、删除）；
- **Usage limits**：D1 / SQLite 持久化限额，官方 dashboard 可创建 / 修改 / 删除，
  `disable` 阈值会阻止后续 mutation / action；
- **Project / Domains**：Project Settings、Project Usage、Custom Domains 使用
  D1 / SQLite 持久化，Dashboard 设置页可编辑；
- **动态表**：官方 Create Table 可以在 schema 外创建新表，表号持久化在
  `_vultro_tables`，重启后自动恢复；
- **分析 / usage**：文档总数、表数量、函数数量、日志数量、文件数、任务数、
  历史条数，以及最近 500 次调用的次数、错误、平均耗时、读写文档数。

Dashboard 内的表编辑会走与 mutation 相同的事务和 schema 校验，并同步通知
WebSocket 订阅者。

### 官方 Convex dashboard 兼容

除了 `apps/dashboard-embedded`，Vultro 也实现了 Convex 自托管 dashboard 依赖的
`_system/frontend/*` 系统 UDF（internal，仅限 Admin 请求）：

- `modules:listForAllComponents`、`getSchemas`、`getTableMapping`、`indexes`
- `paginatedTableDocuments`、`getById`、`listById`、`addDocument`、
  `patchDocumentsFields`、`replaceDocument`、`deleteDocuments`、`clearTablePage`
- `paginatedScheduledJobs`、`scheduler.getArgs`、`listCronJobs`、`listCronJobRuns`
- `paginatedDeploymentEvents`（由文档变更历史映射为 add/update/delete_documents）
- `/api/shapes2`（Data / Schema 页的 Generated schema）与
  `/api/json_schemas?byComponent=true`（Settings / 集成页的组件表结构）
- `/api/app_metrics/stream_function_logs`（执行日志流，含结构化 `logLines`、
  `usageStats`、参数和返回字节数）与基础 app_metrics 指标接口
- `/_dashboard/api/usage` 与 `/api/usage`（调用次数 / 错误 / 耗时 / 读写文档统计）
- `/list_usage_limits`、`/create_usage_limit`、`/update_usage_limit/:id`、
  `/delete_usage_limit/:id`、`/get_current_usage`（自托管 usage limits 持久化
  + 从执行日志汇总当前用量；`disable` 限额会阻止 mutation/action）
- 执行日志持久化到 `_vultro_execution_logs`（SQLite / D1，按 namespace 保留
  最近 500 条）；DO 重启后 Project Usage、Logs 和 usage limits 的当前用量
  不会归零
- `backendState`、`deploymentState`、`getVersion`、`components:list`
- `fileStorageV2.numFiles` / `fileMetadata` / `getFile` / `generateUploadUrl` /
  `deleteFile(s)`

`Authorization: Convex <admin key>` 且在 localhost（或 token 匹配
`VULTRO_ADMIN_TOKEN`）时才能访问这些函数；普通客户端仍然只能调用 public 函数。

### 安全

Dashboard 默认只对 **localhost** 开放，且拥有完整读写权限：

- 非 localhost 请求默认没有数据权限；
- 设置 Worker secret `VULTRO_ADMIN_TOKEN` 后，dashboard API 需要 admin key；
  Dashboard 登录框会把 key 存在 `sessionStorage`，通过 `x-vultro-admin-key` 发送；
- 设置 `VULTRO_DASHBOARD_READ_ONLY=true` 后，禁止写表、清空表以及运行
  mutation / action（query 仍可运行）；
- 设置 `VULTRO_DASHBOARD=false` 可完全关闭 Dashboard；
- JWT：设置 `VULTRO_AUTH_JWKS_URI`（或 `VULTRO_AUTH_DOMAIN`）以及可选的
  `VULTRO_AUTH_ISSUER` / `VULTRO_AUTH_AUDIENCE` 后，HTTP 与 WebSocket 会校验
  `Authorization: Bearer <jwt>`，`ctx.auth.getUserIdentity()` 返回验签后的身份；
- 独立前端跨域访问时，配置了 token 的 deployment 允许任意前端来源（token 是
  权限边界）；未配置 token 时只允许 `VULTRO_DASHBOARD_ORIGINS`（逗号分隔，
  默认 `http://localhost:5174`），避免任意网页读取本地数据。

> Dashboard 是开发工具，不是面向终端用户的管理后台。生产环境请设置
> `VULTRO_ADMIN_TOKEN`，或直接关闭 Dashboard。

### 直接使用 DashboardService

```ts
import { DashboardService } from "@vultro/core";

const dashboard = new DashboardService(runtime, {
  adminToken: env.VULTRO_ADMIN_TOKEN,
  readOnly: env.VULTRO_DASHBOARD_READ_ONLY === "true",
  // 允许跨域访问的前端 origin；默认 http://localhost:5174
  allowedOrigins: env.VULTRO_DASHBOARD_ORIGINS?.split(","),
});
const response = await dashboard.handle(request);
```

## Convex components

当前通过运行时显式注册组件（不需要 CLI 构建期分析）：

```ts
const runtime = createRuntime({
  schema,
  modules: { messages },
  components: {
    counter: {
      schema: counterSchema,
      modules: { counter: counterFunctions },
    },
  },
});
```

- 组件表在 SQLite 中映射为 `<component>/<table>`（嵌套为
  `parent/child/table`），与 app 同名表隔离；
- 组件函数仍写 `ctx.db.query("items")`；
- HTTP / WebSocket 请求携带 `componentPath: "counter"` 即可调用；
- 官方 dashboard 的系统 UDF 携带 `componentId` 时会自动切换到组件
  Runtime：Data / Schema / Files / Schedules / Logs 页都能按组件浏览和编辑；
- 组件和 app 共享事务锁、提交版本号与同步通知，因此订阅能实时刷新。

组件现在拥有独立的 `ctx.storage` / `ctx.scheduler` 命名空间：

- 文件、上传 token、计划任务、cron 都按组件隔离；
- Dashboard 文件页和官方 dashboard 的 Files 页可以通过组件 id 查看组件文件；
- 计划任务列表会显示组件字段，可在 Dashboard / 官方 Schedules 页筛选；
- 组件调度任务由 DO alarm 在组件 Runtime 里执行；
- Deployment 快照会包含每个组件的文件和计划任务数据。

`vultro codegen` 会静态解析 `convex/convex.config.ts` 的 `defineApp()` /
`app.use(component, { name })`，生成 `convex/_generated/components.ts`；
Worker 只需要把生成的 `components` 传给 `createRuntime()`，不再手写组件注册：

```ts
import { components } from "../convex/_generated/components";

const runtime = createRuntime({ schema, modules, components });
```

组件可以继续 mount 子组件，CLI 会递归解析成 `parent.child`：

```ts
// components/counter/convex.config.ts
import { defineComponent } from "convex/server";
import notes from "./components/notes/convex.config";

const counter = defineComponent("counter");
counter.use(notes);
export default counter;
```

生成的 `components.ts` 会嵌套 `components: { notes: { ... } }`，运行时：

- `componentPath: "counter.notes"` 调用子组件函数；
- 子组件表物理名为 `counter/notes/<table>`；
- storage / scheduler / cron 的 namespace 为 `counter.notes`；
- Dashboard / 官方 dashboard 的组件选择器和 `componentId` 都使用
  `counter.notes`；
- Deployment 快照用 `counter.notes` 作为 key 保存和恢复。

### 存储后端（SQLite / R2 / D1）

Vultro 默认零配置运行在 Durable Object SQLite 上；部署到 Cloudflare 时可以增加
两个可选绑定：

```ts
// apps/play/cloudflare.config.ts
env: {
  VULTRO_R2: bindings.r2({ name: "vultro-play-storage" }),
  VULTRO_D1: bindings.d1({ name: "vultro-play" }),
}
```

- **R2**：`ctx.storage` 的内容写入 R2 对象
  `objects/<storageId>`（组件为 `<component>/objects/<storageId>`），
  SQLite 保留元数据和 base64 副本用于快照 / R2 不可用时回退；读取优先走 R2。
- **D1（直连模式）**：设置 `VULTRO_DOCSTORE=d1` 后，文档、scheduler、
  cron、文件元数据和 deployment 快照都使用 D1：
  - `_vultro_documents`：文档；
  - `_vultro_scheduled_jobs`：计划任务；
  - `_vultro_crons`：周期任务；
  - `_vultro_storage_files` / `_vultro_storage_uploads`：文件元数据；
  - `_vultro_snapshots`：History 页快照。
  用户 query / mutation 走全异步 `D1AsyncTransaction` + `D1AsyncQueryBuilder`，
  直接 `await` D1 扫描 / 批量写入；Dashboard 的 tables / analytics / documents /
  history / snapshot 读取也走 `scanTableAsync`、`listHistoryAsync` 等异步方法，
  D1 直连模式不再依赖文档 mirror 返回数据。`flushBackends()` 保证响应返回前
  落库；重启后全部从 D1 恢复。DO SQLite 只作为 Cloudflare Durable Object
  的平台壳，D1 直连模式不再读写其中的业务表。
- **D1（快照模式，默认）**：不设置 `VULTRO_DOCSTORE` 时，每次提交后台写穿
  完整 deployment 快照到 `_vultro_deployment_state`，冷启动本地为空时恢复。
- **Dashboard**：`GET /_dashboard/api/backends` 返回 SQL / R2 / D1 状态；
  `POST /_dashboard/api/backends/d1/persist` 立即写穿；
  `POST /_dashboard/api/backends/d1/restore` 从 D1 恢复当前 deployment。

本地 `cf dev` 会自动启动 R2 / D1 模拟器，无需真实 Cloudflare 账号；部署时把
`bindings.d1({ name })` 换成真实数据库名 / ID 即可。

### Project Settings / Usage / Custom Domains

自托管版本把 Convex Cloud 的项目页能力落到 deployment 自己的存储：

- `_vultro_project_settings`：project / team / deployment name、创建 / 更新时间；
- `_vultro_custom_domains`：自定义域名、TXT 校验 token、pending/active 状态和 DNS target；
- usage 来自持久化的执行日志 + `_vultro_usage_limits`，与官方 Usage Limits
  页共用数据；Durable Object 重启后会重新加载，不会重置当天 / 当月用量。

Dashboard API：

```text
GET   /_dashboard/api/project
PATCH /_dashboard/api/project
GET   /_dashboard/api/project/usage
GET   /_dashboard/api/project/domains
POST  /_dashboard/api/project/domains
POST  /_dashboard/api/project/domains/:domain/delete
```

官方 dashboard 的自托管设置页会禁用 Project Settings / Project Usage /
Custom Domains 入口（官方 UI 的既定行为），但对应平台接口和 `_system/frontend`
查询已返回真实持久化数据；`apps/dashboard-embedded` 的「设置」页提供完整的
编辑 / 查看 / 域名 CRUD。

官方 self-hosted dashboard 已在 `apps/dashboard-official` 中 vendor fork：

- `/settings/project` — Project Settings
- `/settings/project-usage` — Project Usage
- `/settings/custom-domains` — Custom Domains

`SettingsSidebar` 已为 self-hosted deployment 启用这三个入口，页面通过
admin key 调用 `/_dashboard/api/project*`。构建和运行方式见
`apps/dashboard-official/README.md`。Convex Cloud 团队计费、真实账单、云备份、
项目级集成仍明确排除在自托管 runtime-cf 等价范围之外。

自定义域名验证 / 绑定需要以下环境变量（可选；未配置时页面会显示 TXT 指引）：

```text
VULTRO_CLOUDFLARE_API_TOKEN        # Zone.DNS Read + Workers Custom Domains Edit
VULTRO_CLOUDFLARE_ACCOUNT_ID
VULTRO_CLOUDFLARE_ZONE_ID          # 可选；不配则按域名自动查 zone
VULTRO_CLOUDFLARE_WORKER_NAME      # 可选；默认从 deployment URL 推断
```

`POST /_dashboard/api/project/domains/:domain/verify` 会检查
`_vultro-verification.<domain>` TXT，成功后调用 Cloudflare Workers Custom
Domains API 绑定并标记 active；没有 token 时明确返回 pending + 配置步骤。

`GET /_dashboard/api/project/usage/cloud` 使用同一组 Cloudflare 配置调用
GraphQL Analytics，返回最近 30 天真实用量。响应包含 `metrics`、`catalog` /
`unsupported`：

```text
VULTRO_CLOUDFLARE_API_TOKEN          # Analytics Read + 下方资源访问权限
VULTRO_CLOUDFLARE_ACCOUNT_ID         # requests / errors / subrequests
VULTRO_CLOUDFLARE_WORKER_NAME        # 可选；按 Worker 名称过滤
VULTRO_CLOUDFLARE_D1_DATABASE_ID     # 可选；databaseIoGb（rows read + written）
VULTRO_CLOUDFLARE_ZONE_ID            # 可选；dataEgressGb（edgeResponseBytes）
VULTRO_CLOUDFLARE_AI_GATEWAY_ID      # 可选；aiGatewayRequests + aiGatewayCostDollars
VULTRO_CLOUDFLARE_API_BASE           # 可选；代理 / 本地 mock 用
```

这些绑定在 `apps/play/cloudflare.config.ts` 中以 `bindings.secret()` 声明：
本地开发写入 `apps/play/.dev.vars`（已被 `.gitignore` 忽略），生产环境用
`cf secret put <NAME>` / `wrangler secret put <NAME>` 注入。**不要把 token
写进 `cloudflare.config.ts` 或任何提交文件。**

- `functionCalls` ← `workersInvocationsAdaptive` requests；
- `databaseIoGb` ← D1 `d1AnalyticsAdaptiveGroups` 的 rows read/written；
- `dataEgressGb` ← zone `httpRequestsAdaptiveGroups` 的 edgeResponseBytes；
- `aiGatewayRequests` / `aiGatewayCostDollars` ← AI Gateway
  `aiGatewayRequestsAdaptiveGroups` 的 `count` + `sum { cost }`；真实
  GraphQL schema 没有 `sum.requests`，成本是 Cloudflare 按 token 计算并返回的估算值；
- `queryMutationComputeGbHours`、action compute、`searchQueryGb` 仍标记为
  `unsupported`：它们不是 Cloudflare 计费单位，Vultro 在本地执行日志里用
  128MB × duration 给出估算值并显示在 usage 表，不冒充 Cloudflare 账单。

本地没有真实 token 时，可用 `bun apps/play/scripts/mock-cloudflare.ts` 启动
GraphQL / billing mock（端口 6793），把 `apps/play/.dev.vars` 中的
`VULTRO_CLOUDFLARE_API_BASE` / `VULTRO_CLOUD_BILLING_URL` 指向
`http://localhost:6793` 后启动 `cf dev`，即可验证整条链路。

云团队 / 账单可选配置：

```text
VULTRO_CLOUD_TEAM_NAME
VULTRO_CLOUD_PROJECT_NAME
VULTRO_CLOUD_BILLING_URL
VULTRO_CLOUD_BILLING_TOKEN
```

配置 billing endpoint 后 `GET /_dashboard/api/project/cloud-account` 会读取
用户自己的云账单 JSON；未配置时返回本地 team/project 和 required 指引。

### SyncDO 分片 / 多区域拓扑

同步层默认是单个 `global` SyncDO；设置 `VULTRO_SYNC_SHARDS`（play 默认 4）
即可横向拆分：

```ts
sync: { shards: 4 } // 或在 cloudflare.config.ts 设置 VULTRO_SYNC_SHARDS
```

- shard 0 沿用实例名 `global`，shard 1..N 使用 `sync-1`...`sync-N`；
- Worker 优先使用 `?shard=N` / `x-vultro-sync-shard`，其次 `?region=` /
  `x-vultro-sync-region` / `request.cf.continent` 做区域亲和，最后按客户端
  IP / User-Agent 做 FNV-1a 一致性哈希；
- `VULTRO_SYNC_REGIONS=enam,weur,apac,eeur` 会把 shard 固定到对应
  Cloudflare Durable Object `locationHint`；play 同时启用 Worker
  `placement: { mode: "smart" }`；
- `VultroDO` 每次提交后把同一个 `version` fan-out 给所有 shard，保证
  不同 shard / 不同区域的连接都推进到同一个提交版本；
- `GET /_dashboard/api/sync-shards` 返回 shard 数量、每个 shard 的
  `latestVersion`、连接数和 `region`；
- `GET /_sync/health?shard=N` 可以定向探活某个 shard。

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
| WebSocket 实时同步 | ✅ | 官方 `ConvexClient` / `ConvexReactClient` 的订阅、mutation、action；支持可配置 SyncDO 分片 |
| 多区域同步拓扑 | ✅ | `VULTRO_SYNC_SHARDS` / `sync.shards` 控制 shard 数；客户端按 IP 一致性哈希或 `?shard=` 路由；提交后版本 fan-out 到所有 shard |
| global-auto SyncCoordinator | ✅ | `VultroSyncCoordinatorDO` 汇总连接数，写入 `VULTRO_SYNC_SHARD_MAP` KV；Worker 优先读 KV map |
| Embedded Dashboard | ✅ | `apps/dashboard-embedded` + `/_dashboard/api/*`，表浏览/编辑、函数运行、Schema、日志、文件、计划任务、历史 |
| 函数日志 / usage | ✅ | 捕获 `console.log/info/warn/error/debug`，写入持久化执行日志与 `/api/app_metrics/stream_function_logs`；`/api/usage` 汇总调用次数、错误、耗时、读写文档，DO 重启后仍保留 |
| 官方 dashboard 兼容 | ✅ | 覆盖 Data / Functions / Schema / Files / Schedules / History / Logs；组件数据按 `componentId` 路由；Logs 页显示结构化日志行与 usageStats；包含 `/api/shapes2`、`stream_function_logs`、`/api/usage` |
| 组件系统 | ✅ | `convex.config.ts` 自动发现 + 生成的 `components.ts`；独立表 / storage / scheduler 命名空间，共享事务与版本号 |
| 部署快照 / 回滚 | ✅ | 导出/恢复 app、components、文件存储；真实事务 + schema 校验；History 页可创建/下载/恢复/导入快照 |
| `ctx.auth.getUserIdentity` | ✅ | JWKS 验签（RS/ES/EdDSA），校验 exp/nbf/iss/aud；HTTP + WebSocket 都支持 Bearer JWT |
| `ctx.scheduler` | ✅ | `runAfter` / `runAt` / `cancel` + DO alarm；支持 `convex/crons.ts` 的 interval / hourly / daily / weekly / monthly / cron 表达式 |
| `ctx.storage` | ✅ | store/get/getUrl/getMetadata/delete/generateUploadUrl；默认 DO SQLite，配置 R2 后内容双写 R2 并优先读取（单文件 25MB） |
| D1 持久化 | ✅ | `VULTRO_DOCSTORE=d1` 时 query/mutation 走全异步 D1 事务与 QueryBuilder；文档 / scheduler / cron / storage 元数据 / 快照全部直接存 D1；默认快照模式保留写穿 |
| Sharded D1 docstore | ✅ | `VULTRO_DOCSTORE=sharded` + `VULTRO_D1_0..N`；按文档 ID 哈希分片，scan/search/vector 跨 shard 合并；跨 shard mutation 非原子 |
| Hyperdrive / Postgres docstore | ✅ | 异步 Hyperdrive client + SQL 适配器；`VULTRO_DOCSTORE=hyperdrive` + `hyperdrive.client`；pg-mem 持久化测试 |
| Hyperdrive / MySQL docstore | ✅ | MySQL 方言翻译 + fake MySQL client 持久化测试；真实 MySQL 连接见 docs |
| `defineConcave` 组合 API | ✅ | DO / RPC / worker / manifest / requiredBindings / wrangler / checkWrangler |
| Worker RPC entrypoints | ✅ | `UdfExecutorRpc` / `ConcaveDataService` / `SyncTransportRpc` |
| isolated UDF execution | ✅ | `createIsolatedUdfExecutor` + `CONCAVE_SERVICE` 远程文档 / storage / scheduler；真实 service binding 已验证文档路径 |
| `httpRouter` / `httpAction` | ✅ | `convex/http.ts` 路由 + GET/POST/...；单 Worker 下通过 `/_http<path>` 访问 |
| `withSearchIndex` / `search` | ✅ | 解析 `searchIndex()`，同步 / D1 QueryBuilder 都支持 token 前缀匹配 + filterFields 等值过滤 + 分页；持久化倒排表随文档写入维护，`searchQueryGb` 按实际读取字节计量 |
| `vectorIndex` / `ctx.vectorSearch` | ✅ | schema 解析、ActionCtx 查询、filter、top-k；本地持久化向量表 + cosine similarity |
| Vectorize 外部后端 | ✅ | Worker binding + HTTP 适配器；真实 32 维索引 upsert/query 已验证 |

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
- **Dashboard 日志在内存中**：只保留当前 Durable Object 实例最近 500 条执行记录；
  `console.*` 输出会放在内存日志里，进程/实例重启后清空，不做持久化审计。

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


## 与 `@concavejs/runtime-cf` 的能力对照

完整的公开 API diff、真实 Cloudflare 验证记录和未实现项见
[`docs/runtime-cf-parity.md`](../../docs/runtime-cf-parity.md)。
