# play

用 `@vultro/core` 在 Cloudflare Durable Objects 上运行一个 Convex 兼容后端，
并通过 React + `convex/react` 实现一个实时 Todo List。

## 结构

```text
apps/play
├── index.html                React 页面入口
├── vultro.config.ts          应用配置：wrangler 绑定注入 + 入口选项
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
    └── styles.css            Todo List 样式
```

Worker 入口由 `@vultro/vite-plugin` 在 Vite 编译期以虚拟模块
`virtual:vultro/entry` 注入：它扫描 `convex/` 生成 schema / 模块 / components
的装配代码，不写进 `_generated/`，所以该目录保持 Convex 标准结构。应用
不需要再维护 `src/index.ts` 模板代码；wrangler 配置由插件读取并注入，
构建产物在 `dist/play/wrangler.json`，项目根目录不会生成 `wrangler.jsonc`。

UI 组件来自仓库根目录的 [`packages/ui`](../../packages/ui)（`@vultro/ui`，
shadcn + Tailwind v4）。`apps/play` 通过 workspace 依赖使用这些组件，不再维护
独立的 Next.js demo 应用。

## 本地运行

```bash
bun install
cd apps/play
bun run dev
```

- Todo List：<http://localhost:8787/>
- 健康检查：<http://localhost:8787/health>
- Component 示例：`components/counter`（`componentPath: "counter"`）与
  `components/counter/components/notes`（`componentPath: "counter.notes"`）

页面会通过 WebSocket 连接 `/api/<version>/sync`。`useQuery(api.todos.list)`
会自动订阅 `todos` 表；任何 mutation 提交后，SyncDO 都会重新执行订阅并
把结果推回 React。

Vultro 不自带 dashboard 页面，可以直接用 Convex 官方的
<https://dashboard-embedded.convex.dev/> 连接本地 deployment：在登录框填
`http://localhost:8787` 和 admin key（设置 `VULTRO_TRUST_LOCALHOST=true` 后
本地可填任意值，否则要与 `VULTRO_ADMIN_TOKEN` 一致）。
兼容层由 `_system/frontend/*` 系统 UDF 与 `/api/shapes2`、`/api/json_schemas`、
`/api/app_metrics/*` 提供，可以浏览 `messages` / `todos` 表、搜索和编辑文档、
运行任意 query / mutation / action、查看 Schema 与执行日志。

本地开发默认**不再**按 localhost 自动放行（Host 头可伪造）。要免 token
访问 dashboard，在 `apps/play/.dev.vars`（已 gitignore）里显式声明：

```bash
# apps/play/.dev.vars
VULTRO_TRUST_LOCALHOST=true
```

`wrangler` / `@cloudflare/vite-plugin` 会自动把这个文件注入本地 Worker。

生产环境必须设置 `VULTRO_ADMIN_TOKEN`。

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
bunx vite build
bun run deploy
```

需要已登录 Cloudflare 账号。`VultroDO` / `VultroSyncDO` 会自动创建为
SQLite-backed Durable Object；React 静态资源由 Cloudflare Assets 提供。

`vultro.config.ts` 还声明了两个可选存储绑定：

- `VULTRO_R2`：`ctx.storage` 内容写入 R2，SQLite 保留元数据与快照副本；
- D1：默认**不声明**；文档和 deployment 快照都在 Durable Object SQLite。
  需要 D1 时在 `vultro.config.ts` 加 `cloudflare.d1`（直连文档再加
  `cloudflare.docstore: "d1"`）；
- 文档默认存在 **Durable Object SQLite**（`cloudflare.docstore` 省略时为
  `"sqlite"`）；需要文档直连 D1 时显式设置 `cloudflare.docstore: "d1"`；
- D1 绑定仍然存在，用于 deployment 快照 / 历史的写穿，不影响文档默认存储。

本地 `vite`（Vite + Cloudflare 插件）会自动启动 R2 / D1 模拟器；`GET /_sync/health?shard=N` 可以
定向探活每个同步 shard。

同步层默认按 `VULTRO_SYNC_SHARDS=4` 拆成 4 个 shard，并用
`VULTRO_SYNC_REGIONS=enam,weur,apac,eeur` 为每个 shard 指定 Cloudflare
`locationHint`；Worker 同时启用 Smart Placement：`GET /_sync/health?shard=N`
定向探活；每个 mutation 的版本会 fan-out 到所有 shard。
