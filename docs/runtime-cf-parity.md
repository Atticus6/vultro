# `@concavejs/runtime-cf` 能力对照

本文件对照 npm 包 `@concavejs/runtime-cf@0.0.1-alpha.21` 的公开导出与 README，
记录 Vultro 当前实现状态、验证证据和明确排除项。

> 结论先说：Vultro 不是 `runtime-cf` 的 API 克隆，而是 Convex 兼容运行时。
> 查询 / mutation / action、事务、schema、索引、组件、cron、scheduler、
> storage、JWT auth、实时同步、Dashboard、search/vector 索引已经可用；
> `runtime-cf` 的 Hyperdrive MySQL 已实现适配器；真实 MySQL 连接尚未验证。

## 状态说明

| 标记 | 含义 |
| --- | --- |
| ✅ | 已实现，有测试或真实运行证据 |
| ⚠️ | 部分实现，或有明确限制 |
| ❌ | 未实现 |
| 🔒 | 已实现但需要用户 Cloudflare 凭据才能验证 / 使用 |

## 1. 公开 API / 组合方式

`runtime-cf` 的公开入口包括：

- `defineConcave` / `createConcaveWorker` / `createConcaveDO` / `createSyncDO`
- `createConcaveDataServiceRpc` / `createUdfExecutorRpc` / `createSyncTransportRpc`
- `doSqlite` / `d1` / `hyperdrive` / `r2` / `vectorize` / `docstoreBlobs`
- `createDocumentSearchStore` / `createDocumentVectorStore` / `createVectorizeStore`
- `requiredBindings` / `wrangler()` / `checkWrangler()`
- 动态 sync 拓扑与 `SyncCoordinatorDO`

| 能力 | Vultro 状态 | 证据 / 备注 |
| --- | --- | --- |
| Worker + Durable Object 组合 | ✅ | [`durable-objects.ts`](../packages/core/src/durable-objects.ts)、[`components.ts`](../packages/core/src/components.ts) |
| `createRuntime` / `createHttpApi` 工厂 | ✅ | 应用通过 `apps/play/src/index.ts` 导出 `VultroDO` / `VultroSyncDO` |
| `defineConcave` 组合 API | ✅ | 返回 DO / RPC / worker / manifest / requiredBindings / wrangler / checkWrangler |
| `requiredBindings` / `checkWrangler` | ❌ | `vultro check` 校验项目 / schema / codegen，不做 Wrangler binding diff |
| `UdfExecutorRpc` | ✅ | Worker RPC entrypoint，转发 query/mutation/action 到 ConcaveDO |
| `ConcaveDataService` RPC | ✅ | Worker RPC entrypoint，供 isolated UDF / service binding 读写数据 |
| `SyncTransportRpc` | ✅ | Worker RPC entrypoint，notify / broadcast 到 SyncDO shards |
| isolated UDF execution | ✅ | 独立 `UdfExecutorRpc` + `CONCAVE_SERVICE` 远程文档 / storage / scheduler；真实 service binding 已验证文档路径 |
| Worker Loader 托管模式 | ❌ | `runtime-cf` 本身也仅用于 managed cloud；自托管不适用 |

## 2. 存储能力

| 能力 | Vultro 状态 | 证据 / 备注 |
| --- | --- | --- |
| DO SQLite docstore | ✅ | `DocumentStore`；默认模式 |
| D1 docstore | ✅ | `D1CachedDocumentStore` / `D1AsyncTransaction`；play 默认 `VULTRO_DOCSTORE=d1` |
| R2 blobstore | ✅ | `StorageService` + R2 内容 / D1 元数据；E2E 与快照恢复已验证 |
| DO SQLite / D1 文件内容 | ✅ | 未配置 R2 时写 SQLite / D1 |
| docstore blobstore（与文档同事务） | ⚠️ | 文件元数据和内容路径已实现，但没有 `runtime-cf` 的 `docstoreBlobs()` 组合 API |
| Hyperdrive / Postgres docstore | ✅ | 异步 client + SQL 适配器（? → $n、BIGSERIAL、ON CONFLICT）；pg-mem 持久化 / 重启测试 |
| Hyperdrive / MySQL docstore | ✅ | MySQL 方言翻译 + fake MySQL client 持久化测试；真实 MySQL 连接未验证 |
| sharded docstore | ✅ | 多 D1 shard，按文档 ID 哈希路由；scan/search/vector 跨 shard 合并；跨 shard mutation 非原子（已文档化） |
| document search store | ✅ | `searchIndex()` / `withSearchIndex` / `search()` + 持久化倒排表（docs / tokens / filters），SQLite 与 D1 都维护 |
| document vector store | ✅ | `vectorIndex()` + `ctx.vectorSearch` + 持久化向量表；本地 cosine similarity |
| Vectorize 外部后端 | ✅ | Worker binding + HTTP 适配器；真实 32 维索引 upsert/query 已验证 |
| deployment 快照 / 恢复 | ✅ | app / components / storage 全量导出恢复 |

## 3. 函数执行与数据模型

| 能力 | Vultro 状态 | 证据 / 备注 |
| --- | --- | --- |
| query / mutation / action | ✅ | `Runtime.runQuery/runMutation/runAction`；官方 Convex 客户端 E2E |
| 事务与回滚 | ✅ | `Transaction` overlay + SQLite 事务；失败不留下副作用 |
| schema 校验 | ✅ | `validateDocument`；写入前执行 |
| 索引 `withIndex` / 排序 / 分页 | ✅ | `QueryBuilder` / `D1AsyncQueryBuilder` |
| 全文搜索 `withSearchIndex` | ✅ | 同步 / D1 查询器都支持 token 前缀匹配、filterFields 等值过滤和分页；倒排表随文档写入维护 |
| 向量索引 | ❌ | 未实现 |
| 组件（component）命名空间 | ✅ | 表名 `parent/child/table`；独立 storage/scheduler/cron |
| HTTP actions | ✅ | `convex/http.ts` + `/_http/*` |
| JWT `ctx.auth` | ✅ | JWKS 验签；比 `runtime-cf` README 中“Convex Auth 未验证”更完整 |
| `ctx.scheduler` | ✅ | runAfter / runAt / cancel + DO alarm |
| `convex/crons.ts` | ✅ | interval / hourly / daily / weekly / monthly / cron |

## 4. 同步拓扑

| 能力 | Vultro 状态 | 证据 / 备注 |
| --- | --- | --- |
| 单 SyncDO | ✅ | 默认 `global` |
| 静态多 shard | ✅ | `VULTRO_SYNC_SHARDS`，提交后版本 fan-out |
| 区域亲和 | ✅ | `VULTRO_SYNC_REGIONS` + DO locationHint |
| `global-auto` 动态扩缩容 | ✅ | `VultroSyncCoordinatorDO` + `VULTRO_SYNC_SHARD_MAP` KV；按连接数扩容，KV 持久化 |
| countryMap / regionMap | ✅ | 真实多区域 Worker + KV shard map 验证：HK -> weur，AS -> apac |
| 客户端按 IP 哈希路由 | ✅ | SyncDO 路由 |

## 5. Cloudflare 扩展能力（Vultro 额外提供）

`runtime-cf` 的公开 API 不包含 usage 账单、后台 Dashboard、自定义域名页面；
这些是 Vultro 为 Convex 自托管 dashboard 兼容额外实现的。

| 能力 | Vultro 状态 | 证据 / 备注 |
| --- | --- | --- |
| Workers requests / errors / subrequests | ✅ 真实账号已验证 | GraphQL `workersInvocationsAdaptive` |
| D1 rows read / written | ✅ 真实账号已验证 | GraphQL `d1AnalyticsAdaptiveGroups` |
| Zone egress bytes | ✅ 真实账号已验证 | GraphQL `httpRequestsAdaptiveGroups` |
| AI Gateway requests | ✅ 真实账号已验证 | `count`（真实 schema 没有 `sum.requests`） |
| AI Gateway cost (USD) | ✅ 真实账号已验证 | `sum { cost }`，Cloudflare 按 token 估算 |
| Cloudflare 账单 API | 🔒 403 | 当前账号的 Billing Read token 仍返回 Authentication error；需要账号级账单权限 |
| 自定义 billing endpoint | ⚠️ 仅 mock 验证 | `VULTRO_CLOUD_BILLING_URL` / `VULTRO_CLOUD_BILLING_TOKEN` |
| 自定义域名 TXT 校验 | ✅ 真实账号已验证 | 真实 DNS TXT + Workers Custom Domains |
| Custom domain 绑定 / 解绑 | ✅ 真实账号已验证 | 创建 `runtime-cf-verify.<zone>`，绑定到真实 Worker 后删除 |
| usage limits | ✅ | D1 / SQLite 持久化，DO 重启后仍生效 |
| 执行日志 / Project Usage 持久化 | ✅ | `_vultro_execution_logs`，重启后恢复 |
| compute GB-hours | ⚠️ 本地估算 | 128MB × duration；不是 Cloudflare 账单单位 |
| searchQueryGb | ⚠️ 本地计量 | 按搜索实际读取的 searchField 字节数写入 `usageStats.textIndexQueryBytes`；不是 Cloudflare 账单单位 |

## 6. 真实 Cloudflare 验证记录

使用本机已登录的 Cloudflare 账号和临时 scoped token 完成：

- Workers requests：9670（30 天）
- D1 rows：2913（30 天）
- Zone egress：0.21414331160485744 GB（30 天）
- AI Gateway requests：49（30 天）
- AI Gateway cost：0.027951535509586335 USD（30 天）

真实多区域 routing 验证：

```text
Worker: vultro-routing-verify
KV: sync-shard-map:global
regions: enam / weur / apac
countryMap: {"HK":"weur"}
regionMap: {"AS":"apac"}

GET /_sync/health
{"ok":true,"shard":1,"region":"weur"}

GET /_sync/health?region=apac
{"ok":true,"shard":2,"region":"apac"}

GET /_sync/health?shard=0
{"ok":true,"shard":0,"region":"enam"}
```

验证完成后已删除 Worker 和 KV namespace。

真实 isolated UDF 验证：

```text
Worker: vultro-isolated-verify
Bindings:
  UDF_WORKER      -> UdfExecutorRpc
  CONCAVE_SERVICE -> ConcaveDataService

GET /test:
{
  "added": {"status":"success","value":"078kg...","version":1796162829644},
  "listed": {"status":"success","value":[
    {"_id":"078kg...","text":"isolated real binding"}
  ]},
  "via":"UDF_WORKER -> CONCAVE_SERVICE -> ConcaveDO"
}
```

隔离 storage / scheduler 真实验证：

```text
GET /storage:
{
  "stored": {"status":"success","value":"e4f80d10..."},
  "read": {"status":"success","value":"isolated storage"}
}

GET /schedule:
{
  "scheduled": {"status":"success","value":"s_2eced5cb..."},
  "listed": {"status":"success","value":[
    {"text":"isolated real binding"},
    {"text":"scheduled iso"}
  ]}
}
```

日志确认调用链：

```text
ConcaveDataService.storageStore -> UdfExecutorRpc.mutation
ConcaveDataService.storageGetMetadata / storageGet -> UdfExecutorRpc.query
ConcaveDataService.schedulerRunAt -> UdfExecutorRpc.mutation
POST https://sync.internal/notify -> 定时任务执行
```

验证完成后已删除临时 Worker。

真实自定义域名流程：

```text
1. POST /_dashboard/api/project/domains         -> pending
2. 在真实 zone 创建 _vultro-verification.<domain> TXT
3. POST /_dashboard/api/project/domains/:domain/verify
4. GET  /accounts/:id/workers/domains          -> hostname 绑定成功
5. DELETE workers/domains/:id + DELETE TXT      -> 清理完成
```

验证结果：

```text
add true pending token-issued true
txt 200 true
verify 200 true active
workers-domains 200 {"hostname":"runtime-cf-verify.vultro.app","service":"vultro","zone_name":"vultro.app","idPresent":true}
cleanup-worker-domain 204
cleanup-txt 200 true
cleanup-local 200
```

真实 Project Usage 页面同时显示：

```text
Cloudflare requests 9670
Cloudflare errors 0
Subrequests 2880
databaseIoGb 2913 rows (cloudflare)
dataEgressGb 0.21414331160485744 GB (cloudflare)
aiGatewayCostDollars 0.02795153550958633 USD (cloudflare)
aiGatewayRequests 49 requests (cloudflare)
```

## 7. 已知缺口与优先级

1. **Cloudflare 账单 API**：当前真实账号的 Billing Read token 仍 403；
   需要账号级账单权限或用户自有 billing endpoint。
2. **isolated UDF scheduler / storage 部署限制**：已通过 `CONCAVE_SERVICE`
   在真实部署验证；依赖主 Runtime 的存储 / 调度服务，隔离 worker 不直接持久化。
3. **Hyperdrive MySQL 真实验证**：适配器已完成并用 fake MySQL client 测试；尚未连接真实 MySQL。
4. **dynamic sync**：`global-auto` Coordinator + KV + countryMap / regionMap 已实现。

## 8. 真实 MySQL / Hyperdrive 连接路径

MySQL 适配器使用 `mysql2/promise` 或任何实现 `MysqlClientLike` 的 client。
Cloudflare Hyperdrive 只提供 connection string，应用需要自己创建 client：

```ts
import { createPool } from "mysql2/promise";
import { createRuntime } from "@vultro/core";

const runtime = createRuntime({
  schema,
  modules,
  mysql: {
    createClient: (env) =>
      createPool({ uri: env.HYPERDRIVE.connectionString }),
  },
});
```

Wrangler：

```jsonc
{
  "hyperdrive": [
    { "binding": "HYPERDRIVE", "id": "replace-with-hyperdrive-id" }
  ]
}
```

当前状态：

- 方言翻译、store CRUD、search/vector、history、Runtime restart 已用 fake
  MySQL client 验证；
- 已尝试真实 Cloudflare Hyperdrive（`vultro-test`，Postgres origin
  `<hyperdrive-origin>:2345`），部署的 Worker 返回：
  `Server connection attempt failed: Connection Refused`；
- 需要可用的 MySQL / Postgres origin，或修复现有 Hyperdrive 配置后重新验证。

## 9. 如何复现真实验证

```bash
# 1. 本地启动
cd apps/play && bunx cf dev --port 8787

# 2. 写入 apps/play/.dev.vars（gitignored）
VULTRO_CLOUDFLARE_API_TOKEN=...
VULTRO_CLOUDFLARE_ACCOUNT_ID=...
VULTRO_CLOUDFLARE_ZONE_ID=...
VULTRO_CLOUDFLARE_D1_DATABASE_ID=...
VULTRO_CLOUDFLARE_AI_GATEWAY_ID=default
VULTRO_CLOUDFLARE_WORKER_NAME=...

# 3. 可选：真实 Vectorize
VULTRO_VECTORIZE_INDEX_NAME=your-32d-index
VULTRO_VECTORIZE_API_TOKEN=...
VULTRO_VECTORIZE_ACCOUNT_ID=...
VULTRO_VECTORIZE_NAMESPACE=vultro
# 生产使用真实 Worker binding：
# VULTRO_VECTORIZE_USE_BINDING=true

# 4. 验证 usage
curl -H 'authorization: Bearer local-demo-key' \
  http://localhost:8787/_dashboard/api/project/usage/cloud

# 5. 打开官方 dashboard Project Usage
# http://127.0.0.1:6792/settings/project-usage
```

真实 token 不应提交；验证完成后删除 `.dev.vars` 并撤销临时 API token。

## 10. 当前阻塞问题（2026-12-02）

以下问题无法在当前仓库内单方面验证，需要真实资源或权限。

### 10.1 Hyperdrive origin 不可达

现有 Hyperdrive：

```text
id:   c5b8…（已脱敏）
name: vultro-test
host: <hyperdrive-origin>:2345
db:   <database>
user: <db-user>
type: PostgreSQL
```

临时 Worker 部署后调用真实 `/test`：

```json
{
  "error": "Server connection attempt failed: Connection Refused",
  "stack": "PostgresError: Server connection attempt failed: Connection Refused"
}
```

本机直连：

```text
ERR write CONNECT_TIMEOUT <hyperdrive-origin>:2345
```

结论：

- MySQL / Hyperdrive 适配器已完成，但真实连接验证失败；
- 需要修复 origin 网络/认证，或提供可用的 MySQL/Postgres connection string
  或新的 Hyperdrive config；
- 临时 Worker `vultro-hyperdrive-verify` 已删除。

### 10.2 Cloudflare 账单 API 403

```text
GET /accounts/:id/billable-usage
403 Authentication error
```

即使给 token 增加 Billing Read，仍返回 403。

需要：

- 账号级 Cloudflare billing 权限；
- 或用户自有 billing endpoint（`VULTRO_CLOUD_BILLING_URL` /
  `VULTRO_CLOUD_BILLING_TOKEN`）。

### 10.3 Coordinator 自动扩容未真实压测

`global-auto` 的 Coordinator + KV + countryMap/regionMap 路由已完成：

- KV / countryMap / regionMap 已真实部署验证；
- Coordinator 按连接数扩容逻辑用 fake DO SQLite 测试。

尚未验证：

- 多个真实 SyncDO shard 持续上报连接数；
- 连接数超过阈值后 Coordinator 写 KV、新 shard 被 Worker 选中。

需要：

- 多客户端连接压测；
- 或提供允许持续运行的多区域测试部署。

### 10.4 真实 MySQL 连接未验证

MySQL 方言翻译、CRUD、search/vector、history、Runtime restart 已用
fake MySQL client 覆盖；但没有真实 MySQL server 或 Hyperdrive MySQL origin。

需要：

```text
mysql://user:password@host:3306/database
```

或 Cloudflare Hyperdrive MySQL config。

### 10.5 当前仍然通过的验证

```text
✓ bun test：260 pass / 0 fail（41 个文件，1022 次断言）
✓ typecheck：141 files 无错误
✓ check:backend：通过（1 个警告）
✓ apps/play cf build 成功
✓ E2E 全部通过
```
