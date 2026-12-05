# vultro

[![CI](https://github.com/Atticus6/vultro/actions/workflows/ci.yml/badge.svg)](https://github.com/Atticus6/vultro/actions/workflows/ci.yml)

一个 **Convex 兼容后端** 的实验项目：内核与平台解耦，同一份用户函数可以跑在
Cloudflare Durable Objects、Bun 或 Node 上。

- 核心运行时：[`packages/core`](./packages/core)（`@vultro/core`）——**平台无关**，
  包含文档存储、事务、查询引擎、索引、action、实时订阅协议与 HTTP API；
- Cloudflare 适配层：[`packages/runtime-cf`](./packages/runtime-cf)（`@vultro/runtime-cf`）——Durable Objects + Worker；
- Bun 适配层：[`packages/runtime-bun`](./packages/runtime-bun)（`@vultro/runtime-bun`）——`Bun.serve` + `Bun.SQL`；
- Node 适配层：[`packages/runtime-node`](./packages/runtime-node)（`@vultro/runtime-node`）——`node:http` + `node:sqlite` + `ws`；
- 测试工具包：[`packages/test`](./packages/test)（`@vultro/test`，`bun:test` 内存后端）；
- CLI：[`packages/cli`](./packages/cli)（`@vultro/cli`，创建 / 初始化项目、生成 `convex/_generated/` 并做项目检查）；
- Vite 插件：[`packages/vite-plugin`](./packages/vite-plugin)（`@vultro/vite-plugin`，`convex/` 变化时自动 codegen）；
- UI 组件：[`packages/ui`](./packages/ui)（`@vultro/ui`，shadcn + Tailwind v4）；
- 示例应用共享代码：[`plays/play-shared`](./plays/play-shared)（`convex/` + React UI + Playwright 用例）；
- 示例应用（Cloudflare）：[`plays/play-cloudflare`](./plays/play-cloudflare)；
- 示例应用（Bun）：[`plays/play-bun`](./plays/play-bun)；
- 示例应用（Node）：[`plays/play-node`](./plays/play-node)；
- 自定义 Bun.serve 示例：[`apps/custom`](./apps/custom)；
- 自托管 Dashboard：[`apps/dashboard-self-hosted`](./apps/dashboard-self-hosted)
  （TanStack Router 文件路由 + `@vultro/ui`，连接任意部署）；
- 项目文档站：[`apps/docs`](./apps/docs)（Vite + React + TanStack Router，
  SSG 生成中文文档与首页）；
- **0 依赖 `@concavejs/*`**。

## 快速开始

从零创建一个新项目（默认 Node 运行时、minimal 模板）：

```bash
bunx @vultro/cli create my-app --install
cd my-app
bun run dev
```

带 React Todo 页面与完整 CRUD 示例：

```bash
bunx @vultro/cli create my-app --template todo --runtime bun --install
```

给已有 Convex / Vite 项目补 Vultro 后端：

```bash
bunx @vultro/cli init --runtime node
```

`init` 会保留已有 `convex/` 函数和脚本，只补 `vultro.config.ts`、
`vite.config.ts`（缺失时）、依赖、`tsconfig.json`（缺失时）与 `.gitignore`。
详见 [CLI 文档](./apps/docs/content/docs/tooling/cli.md)。

```bash
bun install
```

Cloudflare（Durable Objects，端口 8787）：

```bash
cd plays/play-cloudflare
bun run dev
```

Bun（端口 8788）：

```bash
cd plays/play-bun
bun run dev
```

Node（端口 8789）：

```bash
cd plays/play-node
bun run dev
```

Bun 原生 `Bun.serve` 示例（端口 3000，数据在 `.vultro/data.sqlite`）：

```bash
cd apps/custom
bun index.ts
```

打开 <http://localhost:8787/> 可以看到一个 **React + `convex/react` 的 Todo List**。
它使用 `useQuery` 实时订阅 Durable Object 中的 `todos` 表，`useMutation`
执行增删改，并带有乐观更新。

Cloudflare 绑定与 Worker 入口由 [`plays/play-cloudflare/vultro.config.ts`](./plays/play-cloudflare/vultro.config.ts)
声明：`defineConfig` 自动注入 VultroDO / VultroSyncDO、D1 / R2 / 同步绑定，
并在 Vite 编译期注入虚拟 Worker 入口（`virtual:vultro/entry`）；wrangler 配置
由 `@vultro/vite-plugin` 读取并注入给 `@cloudflare/vite-plugin`，构建产物在 `dist/play/wrangler.json`。
应用不再需要手写 `src/index.ts` 模板代码，`convex/_generated/` 也保持
Convex 标准结构。

核心还实现了 `ctx.storage`（文件存储，可选 R2 内容后端）、D1 直连文档存储 / deployment 快照写穿与冷启动恢复、usage limits 持久化与 enforce、动态 createTable、`ctx.scheduler`（runAfter / runAt /
cancel + Durable Object alarm）、`convex/crons.ts` 周期任务和
`convex/http.ts` HTTP actions、JWT 身份校验（`ctx.auth`）和 Convex components（`convex.config.ts` 自动发现，支持嵌套 `parent.child` 组件，组件拥有独立的表 / 文件 / 计划任务命名空间）；文档变更历史和 Deployment 快照（创建 / 下载 / 恢复 / 导入）通过核心 API 提供；同步层支持 `VULTRO_SYNC_SHARDS` 分片与 `VULTRO_SYNC_REGIONS` 区域亲和（DO locationHint），提交版本会 fan-out 到所有 shard；官方 Convex 自托管 dashboard 的 Data / Functions / Schema / Files / Schedules / History / Logs 页可以直接连接 Vultro（通过 `_system/frontend/*`、`/api/shapes2` 与 `/api/app_metrics/*` 兼容层，组件数据可按 `componentId` 浏览和编辑；Logs 页会显示 `console.*` 结构化日志与 usageStats，`/api/usage` 提供调用统计）。`plays/play-shared/convex/demo.ts` / `http.ts` / `crons.ts` 有可直接运行的示例。

Dashboard 有两种用法：

1. **官方 embedded dashboard**：<https://dashboard-embedded.convex.dev/>，
   在登录框填 `http://localhost:8787` 和 admin key（本地在 `.dev.vars` 设置
   `VULTRO_TRUST_LOCALHOST=true` 后，token 可填任意值）；
2. **自带的自托管 dashboard**：`apps/dashboard-self-hosted`，基于 TanStack
   Router 文件路由与 `@vultro/ui`，作为纯 SPA 连接任意部署：

   ```bash
   cd apps/dashboard-self-hosted
   bun run dev   # http://localhost:6790
   ```

   登录 Deployment URL（例如 `http://localhost:8787/v1`）与 admin key 后，
   可以查看 Health 指标图表、浏览 / 筛选 / 编辑表数据、运行
   query / mutation / action、查看 Schema 图形与文件、执行日志、写入历史，
   管理调度任务与 usage limits。

系统 UDF 默认只允许 localhost 访问；生产环境必须设置 `VULTRO_ADMIN_TOKEN`。

用官方 Convex 客户端验证：

```bash
cd plays/play-cloudflare
bun run test:e2e   # 需要先启动 bun run dev
```

## Codegen 与检查

`@vultro/cli` 参考 `@concavejs/cli` 的 `codegen` / `check` 工作流，但完全独立实现：

```bash
bun run codegen        # 生成 plays/play-shared/convex/_generated/
bun run check:backend  # 校验 schema、函数模块、生成文件与 TypeScript
```

`codegen` / `check:backend` 只由 `@vultro/play-shared` 拥有，所有 play app
共享同一份生成结果。需要单包任务时使用 Turbo filter：

```bash
bunx turbo run codegen --filter=@vultro/play-shared
bunx turbo run typecheck --filter=play-cloudflare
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

开发时也可以交给 Vite 插件自动生成：`plays/play-cloudflare` 已在 `vite.config.ts` 中接入
`@vultro/vite-plugin`，`convex/` 下新增 / 修改 / 删除文件后会防抖执行 codegen；
构建前也会生成一次。用法见 [`packages/vite-plugin`](./packages/vite-plugin)。

## UI 组件

`packages/ui` 是 shadcn + Tailwind v4 组件包（`@vultro/ui`），`plays/play-*`
通过 workspace 依赖直接使用：

```tsx
import { Button } from "@vultro/ui/components/button";
```

`plays/play-shared/src/client.tsx` 会先加载 `@vultro/ui/globals.css`，再加载应用
自己的深色样式，因此 shadcn 的主题变量和 play 的视觉风格可以共存。

新增组件：

```bash
bunx --bun shadcn@latest add card input checkbox badge separator -c packages/ui
```

## 测试

```bash
bun run test          # 通过 Turbo 跑各包的 bun:test 单元测试
bun run typecheck     # 通过 Turbo 跑各包的 tsc
bun run build         # 通过 Turbo 构建所有 app / Worker / 文档
```

批量命令由 Turbo 编排（`turbo.json`）；单包任务使用
`bunx turbo run <task> --filter=<package>`。多包共享的依赖版本在根
`package.json` 的 `catalog` 统一管理，包内使用 `"catalog:"`。CI 与本地共享
Vercel Remote Cache（`TURBO_TOKEN` secret + `TURBO_TEAM` variable）。

发布新版本：

```bash
bun run release:minor   # bumpp 更新版本、提交、打 tag 并 push
```

tag 会触发 GitHub Actions：测试通过后把 `packages/*` 发布到 npm。发布前会
用 Vite（Rolldown）把每个包构建成 `dist/*.js`，并用 tsc 生成 `.d.ts`；
`scripts/publish.ts` 只把构建产物、README 和改写后的 `package.json` 放进
`.release/` 再发布。本地可用 `bun run release:publish:dry` 检查发布内容。
需要在仓库配置 `NPM_TOKEN` secret。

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
- [项目文档站源码](./apps/docs)（可本地运行或静态部署）
- [play 应用](./plays)

项目文档站使用 Vite + React + TanStack Router 做 SSG，内容在
`apps/docs/content/docs/`，按运行时分为总览、核心、Cloudflare、Bun、Node 与
工具章节：

```bash
cd apps/docs
bun run dev       # http://localhost:6791
bun run build     # 输出 dist/
bun run preview
```


## 能力对照

与 `@concavejs/runtime-cf` 的公开 API / 能力清单、真实账号验证记录和未实现项见
[`docs/runtime-cf-parity.md`](docs/runtime-cf-parity.md)。
