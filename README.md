# vultro

一个在 Cloudflare Durable Objects 上实现 **Convex 兼容后端** 的实验项目。

- 核心运行时：[`packages/core`](./packages/core)（`@vultro/core`）；
- 测试工具包：[`packages/test`](./packages/test)（`@vultro/test`，`bun:test` 内存后端）；
- CLI：[`packages/cli`](./packages/cli)（`@vultro/cli`，生成 `convex/_generated/` 并做项目检查）；
- UI 组件：[`packages/ui`](./packages/ui)（`@vultro/ui`，shadcn + Tailwind v4）；
- 示例应用：[`apps/play`](./apps/play)（React + `convex/react` todo list + Convex 风格的 `convex/` 函数，并直接使用 `@vultro/ui`）；
- Dashboard 前端：[`apps/dashboard-embedded`](./apps/dashboard-embedded)（纯前端 SPA，兼容 Convex embedded dashboard 的 postMessage 凭据协议）；
- 目标：用 Durable Object 自己实现 Convex 的文档存储、事务、查询、action 与实时订阅；
- **0 依赖 `@concavejs/*`**。

## 快速开始

```bash
bun install
cd apps/play
bunx cf dev --port 8787
```

另开一个终端启动 dashboard 前端（默认 5174）：

```bash
bun run dev:dashboard
```

打开 <http://localhost:8787/> 可以看到一个 **React + `convex/react` 的 Todo List**。
它使用 `useQuery` 实时订阅 Durable Object 中的 `todos` 表，`useMutation`
执行增删改，并带有乐观更新。

核心还实现了 `ctx.storage`（文件存储，可选 R2 内容后端）、D1 直连文档存储 / deployment 快照写穿与冷启动恢复、usage limits 持久化与 enforce、动态 createTable、`ctx.scheduler`（runAfter / runAt /
cancel + Durable Object alarm）、`convex/crons.ts` 周期任务和
`convex/http.ts` HTTP actions、JWT 身份校验（`ctx.auth`）和 Convex components（`convex.config.ts` 自动发现，支持嵌套 `parent.child` 组件，组件拥有独立的表 / 文件 / 计划任务命名空间）；文档变更历史和 Deployment 快照（创建 / 下载 / 恢复 / 导入）在 Dashboard 的「历史」页；同步层支持 `VULTRO_SYNC_SHARDS` 分片与 `VULTRO_SYNC_REGIONS` 区域亲和（DO locationHint），提交版本会 fan-out 到所有 shard；`apps/dashboard-official` vendored fork 也包含官方 dashboard 的 Project Settings / Project Usage / Custom Domains 页面；官方 Convex 自托管 dashboard 的 Data / Functions / Schema / Files / Schedules / History / Logs 页也可以直接连接 Vultro（通过 `_system/frontend/*`、`/api/shapes2` 与 `/api/app_metrics/*` 兼容层，组件数据可按 `componentId` 浏览和编辑；Logs 页会显示 `console.*` 结构化日志与 usageStats，`/api/usage` 提供调用统计）。`apps/play/convex/demo.ts` / `http.ts` / `crons.ts` 有可直接运行的示例，
Dashboard 的「文件」「计划任务」页可以上传文件、查看并立即执行计划任务。

Dashboard 只有 **embedded page** 一个入口，打开
<http://localhost:5174/data?deploymentUrl=http://localhost:8787>：
可以浏览/搜索/编辑表数据、运行 query / mutation / action、查看 Schema、
执行日志和分析数据。Dashboard API 默认只允许 localhost 访问；生产环境可设置
`VULTRO_ADMIN_TOKEN` 或只读模式。

`apps/dashboard-embedded` 是纯前端应用，与 Convex 官方的
<https://dashboard-embedded.convex.dev/> 使用同一套嵌入协议：
iframe 发出 `dashboard-credentials-request`，宿主回复
`dashboard-credentials`（包含 `adminKey` / `deploymentUrl` / `deploymentName` /
`visiblePages`）。核心不再提供 `/_dashboard` 本地页面，只保留
`/_dashboard/api/*`。

用官方 Convex 客户端验证：

```bash
cd apps/play
bun scripts/e2e.ts
```

## Codegen 与检查

`@vultro/cli` 参考 `@concavejs/cli` 的 `codegen` / `check` 工作流，但完全独立实现：

```bash
bun run codegen        # 生成 apps/play/convex/_generated/
bun run check:backend  # 校验 schema、函数模块、生成文件与 TypeScript
```

在 `apps/play` 内也可以直接使用包脚本：

```bash
cd apps/play
bun run codegen
bun run check:backend
```

`codegen` 会扫描 `convex/` 下的模块，生成 `api.d.ts`、`api.js`、`dataModel.d.ts`、
`server.d.ts`、`server.js`。默认使用官方 `ApiFromModules` 与
`DataModelFromSchemaDefinition` 推导类型；也支持：

```bash
vultro codegen --static-api --static-data-model
```

`check` 会检查项目结构、schema 表 / 索引、生成文件是否最新、明显的兼容性告警
和 TypeScript 类型；`--fix` 可以安全重生成过期文件，`--json` / `--strict`
适合 CI：

```bash
vultro check --json --strict
vultro check --fix
```

## UI 组件

`packages/ui` 是 shadcn + Tailwind v4 组件包（`@vultro/ui`），`apps/play`
通过 workspace 依赖直接使用：

```tsx
import { Button } from "@vultro/ui/components/button";
```

`apps/play/src/client.tsx` 会先加载 `@vultro/ui/globals.css`，再加载应用
自己的深色样式，因此 shadcn 的主题变量和 play 的视觉风格可以共存。

新增组件：

```bash
bunx --bun shadcn@latest add card input checkbox badge separator -c packages/ui
```

## 测试

```bash
bun test              # packages/core + packages/test + packages/cli 的 bun:test 单元测试
bun run typecheck     # 生成 Cloudflare 类型后做全仓 TypeScript 检查
```

后端测试使用 [`@vultro/test`](./packages/test) 的 `createTestBackend()`：
直接运行真实 Runtime 与内存 SQLite，不启动 server。

```ts
import { createTestBackend } from "@vultro/test";

const t = createTestBackend({
  modules: { "messages.ts": messages, "schema.ts": schema },
});
await t.mutation("messages:send", { body: "hi" });
await t.close();
```

## 文档

- [核心架构与兼容性说明](./packages/core/README.md)
- [CLI 使用说明](./packages/cli/README.md)
- [play 应用](./apps/play)


## 能力对照

与 `@concavejs/runtime-cf` 的公开 API / 能力清单、真实账号验证记录和未实现项见
[`docs/runtime-cf-parity.md`](docs/runtime-cf-parity.md)。
