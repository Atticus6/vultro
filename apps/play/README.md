# play

用 `@vultro/core` 在 Cloudflare Durable Objects 上运行一个 Convex 兼容后端，
并通过 React + `convex/react` 实现一个实时 Todo List。

## 结构

```text
apps/play
├── index.html                React 页面入口
├── cloudflare.config.ts      声明 VultroDO / VultroSyncDO 与静态资源
├── components/counter/      Convex component（含嵌套 notes 子组件）
├── convex/
│   ├── convex.config.ts      mount counter 组件
│   ├── schema.ts             messages / todos 表 + 索引
│   ├── messages.ts           send / list（最小后端示例）
│   ├── todos.ts              Todo List 的 query / mutation
│   └── e2e.ts                端到端测试辅助函数
├── scripts/e2e.ts            官方 Convex 客户端验收脚本
└── src/
    ├── App.tsx               Todo List UI（useQuery / useMutation / 乐观更新）
    ├── client.tsx            ConvexProvider + ConvexReactClient + Tailwind/shadcn 主题
    ├── index.ts              createRuntime + 导出 DO / Worker
    └── styles.css            Todo List 样式
```

UI 组件来自仓库根目录的 [`packages/ui`](../../packages/ui)（`@vultro/ui`，
shadcn + Tailwind v4）。`apps/play` 通过 workspace 依赖使用这些组件，不再维护
独立的 Next.js demo 应用。

## 本地运行

```bash
bun install
cd apps/play
bunx cf dev --port 8787
# 另开一个终端：dashboard 前端（纯前端，默认 5174）
bun run dev:dashboard
```

- Todo List：<http://localhost:8787/>
- Dashboard（embedded page）：<http://localhost:5174/data?deploymentUrl=http://localhost:8787>
- 健康检查：<http://localhost:8787/health>
- Component 示例：`components/counter`（`componentPath: "counter"`）与
  `components/counter/components/notes`（`componentPath: "counter.notes"`）

页面会通过 WebSocket 连接 `/api/<version>/sync`。`useQuery(api.todos.list)`
会自动订阅 `todos` 表；任何 mutation 提交后，SyncDO 都会重新执行订阅并
把结果推回 React。

Dashboard 的唯一 UI 是 `apps/dashboard-embedded`（embedded page），
默认运行在 `http://localhost:5174`；play 只提供 `/_dashboard/api/*` 接口，
不再提供 `/_dashboard` 本地页面。可以浏览 `messages` / `todos` 表、搜索和
编辑文档、运行任意 query / mutation / action、查看 Schema、执行日志与分析数据。
默认只允许 localhost 访问；生产环境可设置 `VULTRO_ADMIN_TOKEN`，或用
`VULTRO_DASHBOARD_READ_ONLY=true` 启用只读模式；部署前端后用
`VULTRO_DASHBOARD_ORIGINS` 配置允许跨域的 origin（逗号分隔）。

## 测试

业务函数的单元测试使用 [`@vultro/test`](../packages/test/README.md)：

```ts
import { createTestBackend } from "@vultro/test";

const t = createTestBackend({
  modules: { "todos.ts": todos, "schema.ts": schema },
});
await t.mutation("todos:add", { text: "写测试" });
await t.close();
```

在仓库根目录运行 `bun test` 即可执行全部 `bun:test` 用例。

## 验收

```bash
# 另开一个终端
cd apps/play
bun scripts/e2e.ts
```

脚本会使用官方 `ConvexHttpClient` 与 `ConvexClient` 验证：

- HTTP query / mutation / action；
- WebSocket 实时订阅与多连接广播；
- WebSocket mutation / action；
- `ConvexError` 的结构化 `errorData`；
- internal 函数在 HTTP 与 WebSocket 上都被拒绝；
- 参数校验错误能正确回传；
- Todo 的 add / list / toggle / updateText / clearCompleted / remove。

## 部署

```bash
cd apps/play
bunx cf build
bunx cf deploy
```

需要已登录 Cloudflare 账号。`VultroDO` / `VultroSyncDO` 会自动创建为
SQLite-backed Durable Object；React 静态资源由 Cloudflare Assets 提供。

`cloudflare.config.ts` 还声明了两个可选存储绑定：

- `VULTRO_R2`：`ctx.storage` 内容写入 R2，SQLite 保留元数据与快照副本；
- `VULTRO_D1`：D1 绑定；
- `VULTRO_DOCSTORE=d1`：文档查询 / mutation 走全异步 D1 事务与
  QueryBuilder；scheduler、cron、文件元数据和快照也都直接存 D1，重启自动
  恢复；`VULTRO_DOCSTORE` 未设置时默认也是 `d1`，需要 SQLite 时必须显式
  设置 `VULTRO_DOCSTORE=sqlite`。

本地 `cf dev` 会自动启动 R2 / D1 模拟器；`GET /_dashboard/api/backends`
可以查看三者状态，`POST /_dashboard/api/backends/d1/persist|restore` 可手动
同步 / 恢复。

同步层默认按 `VULTRO_SYNC_SHARDS=4` 拆成 4 个 shard，并用
`VULTRO_SYNC_REGIONS=enam,weur,apac,eeur` 为每个 shard 指定 Cloudflare
`locationHint`；Worker 同时启用 Smart Placement：
`GET /_dashboard/api/sync-shards` 查看每个 shard 的连接数与最新提交版本，
`GET /_sync/health?shard=N` 定向探活；每个 mutation 的版本会 fan-out 到
所有 shard。
