# vultro 项目规范

本文件是面向 AI / 人类贡献者的项目约定。**所有新增或修改的代码都必须遵守这里的规则。**

## 项目定位

Vultro 是一个 **Convex 兼容后端运行时**，内核与平台解耦，可在两个平台上运行：

- 核心运行时：`packages/core`（`@vultro/core`）——**平台无关**，包含事务、
  查询引擎、索引、同步协议、HTTP API、官方 dashboard 兼容层；
- Cloudflare 适配层：`packages/runtime-cf`（`@vultro/runtime-cf`）——Durable Objects + Worker；
- Bun 适配层：`packages/runtime-bun`（`@vultro/runtime-bun`）——`Bun.serve` + `Bun.SQL`（SQLite 文件）；
- Node 适配层：`packages/runtime-node`（`@vultro/runtime-node`）——`node:http` + `node:sqlite` + `ws`；
- 测试工具包：`packages/test`（`@vultro/test`）；
- CLI：`packages/cli`（`@vultro/cli`，提供 `create` / `init` / `codegen` / `check` 等命令）；
- Vite 插件：`packages/vite-plugin`（`@vultro/vite-plugin`，`convex/` 变化时自动 codegen）；
- UI 组件：`packages/ui`（`@vultro/ui`，shadcn + Tailwind v4）；
- 文件存储接口：`packages/core/src/storage`（`@vultro/core/storage`）——
  `Storage` 接口、元数据持久化与默认 `StorageService`；
- 文件存储后端（每种一个包）：`packages/storage-r2`（Cloudflare R2）、
  `packages/storage-local`（Bun / Node 本地文件夹）、`packages/storage-s3`
  （S3 / MinIO）；
- 文档存储接口：`packages/core/src/docstore.ts`（`@vultro/core/docstore`）；
  后端每种一个包：`packages/docstore-sqlite` / `-d1` / `-postgres` /
  `-mysql`。每个包的主入口是纯选择器（name / runtimes / module /
  exportName），`./runtime` 子路径注册真正的 `create()` 实现；配置不匹配时
  在启动 / 打包阶段直接报错；
- 示例应用共享代码：`plays/play-shared`（`@vultro/play-shared`）——
  `convex/` 业务函数、React UI、Convex components、单元测试与 Playwright 用例；
- 示例应用（Cloudflare）：`plays/play-cloudflare`——共享代码 + `@vultro/runtime-cf`；
- 示例应用（Bun）：`plays/play-bun`——共享代码 + `@vultro/runtime-bun`；
- 示例应用（Node）：`plays/play-node`——共享代码 + `@vultro/runtime-node`；
- 自定义 Bun 服务器示例：`apps/custom`——直接使用 `Bun.serve` 组合共享代码；
- 自托管 Dashboard：`apps/dashboard-self-hosted`——TanStack Router 文件路由 +
  `@vultro/ui` 的纯 SPA，通过 HTTP / WebSocket 连接任意部署；不新增后端，
  不绕过 `_system/frontend/*` 与 `/api/*` 的鉴权；
- 项目文档站：`apps/docs`——Vite + React + TanStack Router 的 **SSG** 站点，
  生成中文文档与首页；内容在 `content/docs/`，导航在 `content/nav.ts`，
  不依赖 Fumadocs / Next.js，构建产物为纯静态 `dist/`。

## 设计系统

界面设计以仓库根目录的 [DESIGN.md](./DESIGN.md) 为准（OpenCode 设计系统：奶油画布、
近黑墨色、全等宽字体、4px 圆角与 1px hairline 分隔线）。

- 所有 UI 工作（布局、颜色、字体、间距、组件）都遵循 DESIGN.md；
- 颜色 / 字体 / 圆角 / 间距只通过 `@vultro/ui/globals.css` 导出的 theme 变量
  （Tailwind 工具类或 CSS 变量）使用，禁止在组件里硬编码 hex、px 或字体名；
- 页面级的深色表面只用于 DESIGN.md 描述的单块 hero / TUI 展示，不当作暗色主题；
- 完成 UI 改动前对照 DESIGN.md 自查：是否还有非等宽字体、大于 4px 的圆角、
  阴影或装饰性渐变。

### 分层原则

**`packages/core` 不允许 import 任何 `cloudflare:*` 模块，也不允许出现
Durable Object / Worker 专属类型。** 平台能力只能通过以下扩展点注入：

- `SqlExecutor`：同步 SQL（DO SQLite / `bun:sqlite`）；
- `D1DatabaseLike`：异步 SQL（D1 / `Bun.SQL`）；
- `SyncEngine` + `SyncSocketLike`：WebSocket 同步，平台只提供握手与发送；
- `setCommitListener()`：提交后通知同步层。

新增平台能力时优先扩展这些接口，而不是把平台代码写进 core。

### 外部 SQL 文档存储

Cloudflare 运行时默认只内置 DO SQLite / D1，**不再内置 Hyperdrive 绑定**。
外部 Postgres / MySQL 通过 `vultro.config.ts` 的 `docStore` 选择后端包：

```ts
import { pgStore } from "@vultro/docstore-postgres";
export default defineConfig({ cloudflare: { docStore: pgStore() } });
```

驱动（`pg` / `mysql2`）只装在 `packages/docstore-postgres` /
`packages/docstore-mysql`，由自定义 Worker 入口通过
`createRuntime({ postgres: { createClient } })` / `mysql: { createClient }`
注入 client。运行时包只依赖自己的默认后端（CF：`docstore-sqlite` + R2；
Bun / Node：`docstore-sqlite` + 本地文件夹），不会引入无关驱动或 Node 内建模块。

### 本地持久化目录（统一 `.vultro/`）

三个运行时的本地开发数据都放在 app 根目录的 `.vultro/` 下，共享同一套
gitignore / 清理 / 备份流程：

- **Cloudflare**：`.vultro/state/v3/{do,d1,r2,kv,...}` —— 由
  `createPlayViteConfig` 给 `@cloudflare/vite-plugin` 传
  `persistState: { path: ".vultro/state" }` 实现（Miniflare 会在后面拼
  版本号 `v3`）；不再产生 `.wrangler/state`。
- **Bun / Node**：`.vultro/data.sqlite` + `.vultro/blobs/objects/<id>`。

**数据格式本来就是同一套**：所有运行时共用 core 的 `_vultro_*` 表
（`_vultro_documents` / `_vultro_storage_files` 等的列完全一致）和相同的
文档 JSON 编码，差异只在物理布局——Cloudflare 是 Miniflare 管理的
「每个 DO 实例一个 sqlite 文件」，Bun / Node 是单个 `data.sqlite`。
因此 DO 的 sqlite 文件不能直接复制给 Bun 用。

跨运行时迁移走 [`DeploymentSnapshot`](/home/atticus/projects/vultro/packages/core/src/snapshots.ts)
（`format: "vultro-snapshot"`、version 1 的运行时无关 JSON）：从一个运行时
导出，在另一个运行时恢复；恢复走真实事务 + schema 校验。生产环境要真正的
「同一份数据」则用外部 SQL（D1 / Postgres / MySQL）+ R2/S3，
见上文「Cloudflare 外部 SQL 文档存储」。

### 绝对约束

1. **禁止新增任何 `@concavejs/*` 依赖。**
   运行时、测试包和示例应用都不能 import `@concavejs/*`。
   如果需要参考 Concave 的行为，下载 npm 包阅读实现即可，但不要把依赖加回来。
2. **保持 Convex API 兼容。**
   用户的 `convex/` 代码应继续使用 `convex/server`、`convex/values`、
   `convex/_generated/*` 等官方路径；不要为了内部实现重命名应用代码。
3. **核心逻辑放在 `packages/core`，平台代码放在适配层。**
   事务、查询引擎、索引、同步协议、HTTP API、官方 dashboard 兼容层都属于 core；
   Durable Object / Worker / RPC 属于 `packages/runtime-cf`，`Bun.serve` / `Bun.SQL`
   属于 `packages/runtime-bun`；示例应用只负责组合和业务函数。
4. **不要提交凭据。**
   `VULTRO_ADMIN_TOKEN`、Cloudflare token、`.dev.vars`、`.env*` 不得出现在提交中。

## 目录结构

```text
packages/core/src              平台无关内核
├── database.ts        文档存储、事务 overlay、索引、QueryBuilder
├── runtime.ts         函数执行、事务边界、ctx 注入、执行日志
├── sync-engine.ts     WebSocket 同步引擎（CF / Bun 共用）
├── http.ts            Convex HTTP API + dashboard 路由
├── storage.ts         ctx.storage 文件存储
├── scheduler.ts       ctx.scheduler 计划任务
├── scheduler-driver.ts 定时任务平台驱动器接口（DO alarm / setTimeout）
├── crons.ts           convex/crons.ts 周期任务
├── system.ts          官方 dashboard 的 _system/frontend/* 兼容层
├── components.ts      Convex components 组合与表命名空间
├── snapshots.ts       Deployment 快照导出 / 恢复
└── ...                其余核心模块

packages/core/src/storage             文件存储接口（ctx.storage）
├── storage.ts         Storage 接口 + StorageService + SQLite 元数据
├── d1-persistence.ts  D1 / 异步 SQL 元数据持久化
├── factory.ts         StorageContext / StorageFactory / 后端选择器
└── blob-store.ts      BlobStore 接口

packages/storage-r2/src              R2 后端（Cloudflare）
packages/storage-local/src           本地文件夹后端（Bun / Node）
packages/storage-s3/src              S3 / MinIO 后端（Bun）
packages/core/src/docstore.ts        文档存储后端接口（name + runtimes + create）
packages/docstore-sqlite/src         SQLite DocumentStore 实现 + 选择器
packages/docstore-d1/src             D1 缓存 / 分片实现 + 选择器
packages/docstore-postgres/src       Postgres 适配与实现 + 选择器
packages/docstore-mysql/src          MySQL 适配与实现 + 选择器

packages/runtime-cf/src                Cloudflare 适配层
├── durable-objects.ts VultroDO / VultroSyncDO（薄适配 SyncEngine）
├── worker.ts          Worker 路由
├── define.ts          defineWorker 组合入口
├── config.ts          vultro.config.ts 的 defineConfig（绑定注入 + 生成入口）
├── rpc.ts             RPC entrypoint 工厂
└── isolated.ts        isolated UDF 执行

packages/runtime-bun/src               Bun 适配层
├── runtime.ts         createBunRuntime（Bun.SQL + SyncEngine）
├── handler.ts         createBunHandler（API + WebSocket handler）
├── scheduler.ts       进程内 setTimeout 定时任务驱动器（Node 复用）
└── sql.ts             Bun.SQL → D1DatabaseLike 适配器

packages/test
├── src/index.ts       createTestBackend 等测试 API
└── test/*.test.ts     测试包自身的测试

packages/cli
├── src/index.ts       vultro 命令入口（create / init / codegen / check / dev / build）
├── src/codegen.ts     生成 convex/_generated/
├── src/check.ts       项目、schema、生成文件与兼容性检查
└── test/*.test.ts     CLI 测试（临时项目目录）

packages/vite-plugin
├── src/index.ts       Vite 插件（dev 监听 / 构建前生成）
├── src/codegen.ts     子进程调用 vultro codegen
├── src/watch.ts       文件过滤 + 防抖串行调度
└── test/*.test.ts     过滤、调度与插件集成测试

packages/ui
├── src/components     shadcn 组件（Button 等）
├── src/lib            cn / 工具函数
├── src/hooks          hooks
└── src/styles          Tailwind v4 + shadcn 主题变量

packages/core/test/*.test.ts   核心单元测试
plays/play-shared/
├── convex/*.ts               共享业务函数 / schema / components
├── convex/_generated/*       由 `bun run codegen` 生成，不要手改
├── src/*.tsx                 共享 React 前端
├── test/*.test.ts            共享业务函数单元测试
├── e2e/*.e2e.ts              各运行时共用的 Playwright 用例
├── scripts/e2e.ts            官方 Convex 客户端 E2E
└── src/vite-config.ts        各 app 共用的 Vite 配置工厂
plays/play-cloudflare/         Cloudflare 运行时 app（vultro.config.ts + Vite）
plays/play-bun/                Bun 运行时 app
plays/play-node/               Node 运行时 app
apps/custom/                  自定义 Bun.serve 示例（复用 play-shared）
apps/dashboard-self-hosted/
├── src/routes/*.tsx           TanStack Router 文件路由（自动生成 routeTree.gen.ts）
├── src/lib/deployment.tsx     登录 / Convex 客户端 / 系统 UDF 订阅
├── src/lib/api.ts             /api/usage、日志、schema、usage limits 的 HTTP 调用
├── src/components/            布局、登录、表格、确认框等
├── test/*.test.ts             URL / schema 解析 / 格式化等纯函数测试
└── vite.config.ts             router 插件 + React + Tailwind（静态 SPA 构建）
apps/docs/
├── content/nav.ts             分区 / 分组 / 页面顺序（唯一导航来源）
├── content/snippets.ts        首页代码示例
├── content/docs/              中文 Markdown 文档（总览 / 核心 / CF / Bun / Node / 工具）
├── scripts/content.ts         Markdown → HTML / TOC / 搜索索引
├── scripts/prerender.ts       遍历路由生成 dist/**/index.html 与 404.html
├── scripts/preview.ts         本地静态预览服务器
├── src/components/            布局、侧边栏、搜索、主题、正文
├── src/pages/                 首页 / 文档页 / 404
├── src/router.tsx             TanStack Router 路由树
├── src/entry-client.tsx       客户端入口
├── src/entry-server.tsx       SSR 渲染入口（供 prerender 调用）
├── src/generated/docs.json    构建期生成，勿手改
└── vite.config.ts             React + Tailwind + 内容生成插件
```

## 代码注释与提交信息（英文）

所有**新增或修改**的代码注释必须使用**英文**，提交信息也必须使用**英文**。

- 存量中文注释不做与功能无关的全库批量翻译；但在改动某段代码时，
  要顺手把它上面的中文注释一并改成英文。

- 每个导出的函数、组件、hook、类型、常量都要有 JSDoc 风格块注释，
  说明「是什么 / 解决什么问题 / 为什么这样设计」，不要只重复函数名。
- 关键业务逻辑、事务边界、鉴权判断、并发/回滚、协议版本、索引维护、
  schema 变更等非显而易见之处，必须在代码旁用英文解释原因和背景。
- 注释解释「为什么」，而不是机械复述代码；复杂算法或协议要分步说明。
- 环境变量、配置项、部署脚本要注明用途、取值来源和修改影响范围。
- 修改逻辑时同步更新相关注释，禁止留下过时、误导性的说明。
- 临时调试代码（`console.log` 等）用完立即删除，不要以注释形式残留。

## CLI 国际化与 README 语言

- CLI 的所有用户可见文案统一通过 `packages/cli/src/i18n.ts` 的
  `localize("English", "中文")` 输出，默认英文；`--lang en|zh` 或
  `VULTRO_LANG` 切换。不要直接拼接只含中文的提示。
- 新增 / 修改命令时同步更新 `packages/cli/src/help.ts` 的中英文帮助。
- 根 README 只维护两种语言：`README.md`（英文，默认）与
  `README.zh-CN.md`（中文），两者互相链接；不要新增其他语言版本。

## 测试规范（bun:test）

统一使用 `bun:test`，**不要引入 vitest / jest / @concavejs/test**。

### 放置位置

- 核心：`packages/core/test/*.test.ts`
- 测试包：`packages/test/test/*.test.ts`
- CLI：`packages/cli/test/*.test.ts`
- 业务函数 / 前端 helper：`plays/play-shared/test/*.test.ts`（如需要）
- 自托管 Dashboard 的纯函数：`apps/dashboard-self-hosted/test/*.test.ts`

### 后端测试必须使用 `@vultro/test`

`@vultro/test` 提供与 `@concavejs/test` 类似的内存测试后端，直接运行真实
`Runtime` / 事务 / 查询引擎，不启动 server。

> `packages/core/test/helpers.ts` 是核心内部的低层测试辅助，用于直接测试
> DocumentStore / Transaction / QueryBuilder；业务函数（convex/ 下的 query、
> mutation、action）测试统一使用 `@vultro/test`。

```ts
import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

describe("messages", () => {
  test("send and list", async () => {
    const t = createTestBackend({
      modules: { "messages.ts": messages, "schema.ts": schema },
      // schema 也可以显式传：schema
    });
    try {
      await t.mutation(api.messages.send, { body: "hi" });
      expect(await t.query(api.messages.list)).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
```

主要 API：

- `t.query(ref, args?)` / `t.mutation(ref, args?)` / `t.action(ref, args?)`
  - 支持 `api.messages.send` 引用或 `"messages:send"` 字符串；
  - 测试调用者受信，可以直接调用 internal 函数。
- `t.run(async (ctx) => ...)`
  - 在真实写事务中执行；正常返回提交，抛错整个事务回滚。
- `t.withIdentity({ subject, email, ... })`
  - 返回同一后端、不同身份的视图；
  - `ctx.auth.getUserIdentity()` 会返回它，默认 issuer 为
    `https://vultro-test.example`。
- `t.close()`
  - 关闭内存数据库；每个测试结束必须调用。
- `t.runtime` / `t.db`
  - 高级调试用途，普通测试优先使用上面的公共 API。

### 测试覆盖要求

每个业务逻辑至少覆盖：

1. 正常路径；
2. 空值 / 边界输入；
3. 未登录 / 无权限（如适用）；
4. 参数校验失败；
5. 错误分支与事务回滚。

关键 CRUD、权限、索引、分页、internal 函数、并发限制、Dashboard 写操作
必须有测试。修 bug 时先补一个能复现该 bug 的测试，再修复代码。

### Postgres 集成测试

`packages/runtime-node` 与 `packages/runtime-bun` 各有一组真实 Postgres 测试，使用 `pg`
连接 Neon Postgres。测试默认跳过；需要显式提供连接串：

```bash
VULTRO_TEST_POSTGRES_URL='postgresql://...' bun run test:postgres
```

连接串只从环境变量读取，**不要写进代码、`.env` 或提交记录**。每个测试会
创建独立 schema，结束后 `DROP SCHEMA ... CASCADE`，不会污染 `public`。
远端 Neon 延迟较高，单测超时为 120s。

### MySQL / TiDB 集成测试

`packages/runtime-node` 与 `packages/runtime-bun` 各有一组真实 MySQL 测试。Node 没有内置
SQL 客户端，测试用 `mysql2` 连接；Bun 1.4 起用内置 `SQL` 原生连接 MySQL /
TiDB，不需要 `mysql2`。测试默认跳过；需要显式提供连接串：

```bash
VULTRO_TEST_MYSQL_URL='mysql://...' bun run test:mysql
```

连接串只从环境变量读取，**不要写进代码、`.env` 或提交记录**。`pg` /
`mysql2` 只作为 `packages/docstore-postgres` / `packages/docstore-mysql` 的
依赖存在，core 仅保留 `PostgresClientLike` / `MysqlClientLike` 抽象接口，
不依赖任何驱动。
每个测试创建独立 database，结束后 `DROP DATABASE`，不会污染连接串里的
默认库。远端 TiDB 延迟较高，单测超时为 120s。

### 端到端测试

三个运行时 app 各自启动，官方 Convex 客户端脚本从共享包运行：

```bash
# Cloudflare
cd plays/play-cloudflare && bun run dev
VULTRO_URL=http://localhost:8787 bun ../play-shared/scripts/e2e.ts

# Bun
cd plays/play-bun && bun run dev
VULTRO_URL=http://localhost:8788 bun ../play-shared/scripts/e2e.ts

# Node
cd plays/play-node && bun run dev
VULTRO_URL=http://localhost:8789 bun ../play-shared/scripts/e2e.ts
```

Playwright 页面测试由 Turbo 串行跑所有 play app（Cloudflare / custom 8787，
Bun 8788，Node 8789，Cloud 8790）：

```bash
bun run test:playwright:cloudflare
bun run test:playwright:bun
bun run test:playwright:node
bun run test:playwright:cloud
bun run test:playwright:custom-cloudflare
# 或一次跑完
bun run test:playwright
```

E2E 覆盖 query / mutation / action、实时订阅、错误格式、internal 隔离和 Todo CRUD。
涉及前端改动时，还应在浏览器中实际操作页面（添加、切换、删除、过滤等）。

GitHub Actions 的 `e2e` job 会按 cloudflare / bun / node 矩阵自动跑完上面的客户端
脚本（不依赖任何外部数据库），与 `playwright` job 的页面测试互为补充。

## 代码格式化

格式化统一用 Bun 内置的 `bun fmt`（与 Prettier 输出一致，无需安装依赖）。

**每个包有自己的 `bunfig.toml`**，因为各包风格不同：

| 包 | `printWidth` | 说明 |
| --- | --- | --- |
| `packages/core` | 90 | |
| `packages/cli` | 88 | |
| `packages/test` | 100 | |
| `packages/ui` | 80 + `semi = false` | shadcn 风格：不写分号，CSS 用 4 空格 |
| `plays/play-*` / `apps/custom` | 90 | `vultro.config.ts` / `tsconfig.json` 保留 tab |
| `plays/play-shared` | 90 | `convex/_generated/**` 不格式化 |
| `apps/dashboard-self-hosted` | 90 | `src/routeTree.gen.ts` 由 TanStack Router 生成，不格式化 |

关键点：**`bunfig.toml` 按运行时当前目录解析，不按文件所在目录**。
所以 `cd` 到包目录再跑 `bun fmt` 才会用该包配置；从仓库根目录直接
`bun fmt` 会忽略所有子包配置。这就是用 Turborepo 统一入口的原因。

```bash
bun run format        # //#format:root 先格式化根文件，再进入每个包执行 bun fmt
bun run format:check  # CI 用，顺序相同，只检查不写文件
```

`plays/play-shared/convex/_generated/**` 是 codegen 产物，由 `ignorePatterns` 排除，
不要手动格式化。

## 依赖版本管理（catalog）

多个包共享的第三方依赖版本统一写在根 [package.json](/Users/atticus/projects/vultro/package.json) 的
`catalog` 中，包内只写 `"catalog:"`：

```json
{
  "catalog": {
    "react": "^19.3.1",
    "vite": "^8.4.1",
    "convex": "^1.51.0"
  }
}
```

包内：

```json
{
  "dependencies": {
    "react": "catalog:"
  }
}
```

约定：

- 只有 **两个及以上** 包使用的依赖才放进 `catalog`；单包依赖保留显式版本。
- `workspace:*` 是本仓库包引用，不放进 `catalog`。
- `peerDependencies` 表达的是兼容范围（例如 `vite: "^7.0.0 || ^8.0.0"`），
  不要改成 `catalog:`。
- 新增共享依赖：先加到根 `catalog`，再把各包版本改成 `"catalog:"`，最后
  运行 `bun install`。
- 升级共享依赖：只改根 `catalog` 并运行 `bun install`，不要逐个包改版本。
- `bun.lock` 必须提交；CI 使用 `bun install --frozen-lockfile`。

## Turborepo 编排

根目录的批量命令统一委托给 Turbo（`turbo.json` 是任务图的唯一来源）：

| 根命令                       | Turbo 任务                     | 说明 |
| ---------------------------- | ------------------------------ | ---- |
| `bun run content`            | `content`                      | 生成 `apps/docs/src/generated/docs.json` |
| `bun run codegen`            | `codegen`                      | 只有 `@vultro/play-shared` 定义，避免多个 app 并发写同一批生成文件 |
| `bun run check:backend`      | `check:backend`                | 依赖 `codegen` |
| `bun run typecheck`          | `typecheck`                    | 依赖 `^typecheck` / `^codegen` / 同包 `codegen` |
| `bun run test`               | `test`                         | 同上；`bun test` 是原生测试命令，不经过任务图 |
| `bun run build`              | `build`                        | 所有带 `build` 脚本的包；产物写入 Turbo 缓存 |
| `bun run test:playwright`    | `test:playwright`              | 串行跑所有 play app，`cache: false` |
| `bun run test:postgres`      | `test:postgres`                | 需要 `VULTRO_TEST_POSTGRES_URL` |
| `bun run test:mysql`         | `test:mysql`                   | 需要 `VULTRO_TEST_MYSQL_URL` |
| `bun run format`             | `format` + `//#format:root`    | 先格式化根文件，再按各包配置格式化 |
| `bun run format:check`       | `format:check` + `//#format:check:root` | 只检查，不写文件 |

约定：

1. **根脚本只做委托**：根 `package.json` 中新增批量命令时写成
   `turbo run <task> ...`，不要在根脚本里直接跑 `bun check` / `bun test` /
   `tsc`。单包执行使用 `turbo run <task> --filter=<package>`。
2. **新任务同时登记三处**：
   - 在 `turbo.json` 的 `tasks` 里声明 `dependsOn` / `outputs` / `cache` / `env`；
   - 在需要执行它的包 `package.json` 里加同名脚本；
   - 在根 `package.json` 里加 `turbo run <task>`（或 `--filter`）入口。
3. **codegen 只有一个 owner**：`codegen` / `check:backend` 只在
   `@vultro/play-shared` 定义。play app 不再单独 `vultro codegen`，避免 5 个
   app 并发写同一批文件；`typecheck` / `test` / `build` 通过 `^codegen`
   和同包 `codegen` 等待它完成。
4. **缓存策略**：codegen 不缓存（`components.manifest.json` 含本机绝对路径，
   跨机器恢复会失效）；format / 浏览器测试 / 真实数据库测试同样不缓存
   （`cache: false`）；纯单元测试、typecheck、build 可缓存。需要环境变量时
   写进任务 `env` / `passThroughEnv`，Turbo 默认是 strict 模式。根级任务用
   `//#task` 注册，例如 `//#format:root`。
5. **产物目录**：build 的 `outputs` 统一在 `turbo.json` 维护
   （`dist/**`、`dist-server/**`、`.output/**`）；新增产物目录时同步更新，
   否则缓存命中会缺文件。
6. **CI 命令与本地一致**：CI 使用 `bun run typecheck` / `bun run test` /
   `bun run build`（或对应 Turbo filter），不要直接调用底层工具绕过任务图。

### 远程缓存（Vercel）

本仓库使用 Vercel Remote Cache：

- 本地：`bunx turbo login` + `bunx turbo link`，或者使用已写入的
  `.turbo/config.json`（team 信息）与 `~/.turbo/config.json`（登录 token）。
  `.turbo/` 已在 `.gitignore` 中，不要提交。
- CI：GitHub Actions 需要 `TURBO_TOKEN` secret（Vercel Access Token）和
  `TURBO_TEAM` variable（team slug，例如 `atticus6s-projects`）；
  `.github/workflows/ci.yml` 顶层 `env` 已经注入这两个值。
- `cache: false` 的任务（Playwright / E2E / 真实数据库 / format）不会上传；
  其余任务自动读写远程缓存。首次可用
  `bunx turbo run <task> --force` 填充，之后跨本地与 CI 复用。
- 修改 `turbo.json` 的任务 `outputs` / `inputs` / `env` 会影响缓存键；新增
  产物目录时必须同步更新，否则远程恢复可能缺文件。

## 修改后的验证流程

每次修改完代码都必须按顺序跑完，全部通过才算完成：

1. **Codegen**：如果修改了 `convex/schema.ts`、`convex/*` 函数或 CLI：
   ```bash
   bun run codegen
   ```
   生成的 `plays/play-shared/convex/_generated/*` 必须一起提交，不要手改。
   如果修改了 `apps/docs/content/` 或 `content/nav.ts`，同时运行：
   ```bash
   bun run content
   ```
   生成的 `apps/docs/src/generated/docs.json` 必须一起提交。
2. **后端检查**：`bun run check:backend`
3. **类型检查**：`bun run typecheck`
   （Turbo 会逐包执行 `bun check`；Cloudflare 绑定类型由 Vite 插件在
   dev / build 时生成到 `.cloudflare/types`，不影响包内 `bun check`）。
   单包检查：`bunx turbo run typecheck --filter=<package>`。
4. **单元测试**：`bun run test`（按包并行；`bun test` 只跑原生测试，不经过任务图）。
5. **格式化**：如果改了源码，跑 `bun run format`，并在提交前确认
   `bun run format:check` 通过。
6. **构建**：如果修改了前端 / Worker 组合 / 配置：
   ```bash
   bun run build   # 所有 app / Worker / 文档；或 turbo run build --filter=<package>
   ```
7. **E2E**：如果修改了 HTTP / WebSocket / 函数执行 / 官方 dashboard 兼容层：
   ```bash
   # Cloudflare（本地 dev 自动放行系统接口，无需 .dev.vars）
   cd plays/play-cloudflare && bun run dev
   VULTRO_URL=http://localhost:8787 bun ../play-shared/scripts/e2e.ts

   # Bun
   cd plays/play-bun && bun run dev
   VULTRO_URL=http://localhost:8788 bun ../play-shared/scripts/e2e.ts

   # Node
   cd plays/play-node && bun run dev
   VULTRO_URL=http://localhost:8789 bun ../play-shared/scripts/e2e.ts
   ```

顺序不可颠倒。任何一步失败都要先修复，再重新从失败的那一步跑完整流程。

## 版本与 npm 发布

版本统一由 [`bumpp`](https://www.npmjs.com/package/bumpp) 管理：

```bash
bun run release:patch   # 0.1.0 -> 0.1.1
bun run release:minor   # 0.1.0 -> 0.2.0
bun run release:major   # 0.1.0 -> 1.0.0
```

`bump.config.ts` 开启了 `recursive` 与 `all`：根和所有 workspace 的
`version` 会一起提升，`execute` 会运行 `bun install --lockfile-only` 更新
`bun.lock`，`all: true` 让 release commit 把 lockfile 一起提交；随后提交
`chore: release vX.Y.Z`、创建同版本 tag 并 push。

tag（`v*`）会触发 `.github/workflows/release.yml`：

1. 测试 job：`bun install --frozen-lockfile` → typecheck → test → build；
2. 发布 job：校验 tag 与 `packages/*` 版本一致，然后运行
   `bun run release:publish`。

`packages/*` 的发布产物必须是 JavaScript，不能直接发布 `src/*.ts`：

- 每个包的 `build` 脚本调用 `scripts/build-package.ts`：Vite（Rolldown）用
  `preserveModules` 把 `src/` 转译成同目录结构的 `dist/*.js`，所有裸模块
  保持 external；随后 `tsc --emitDeclarationOnly` 生成 `.d.ts`，再由
  `scripts/fix-dts.ts` 把声明里的 `.ts` 相对导入改成 `.js`。
- `scripts/publish.ts` 会生成 `.release/<包名>/`，其中只包含 `dist/`、
  README 和改写后的 `package.json`（`exports` / `bin` 指向 `dist`，
  `workspace:*`、`catalog:` 解析成具体版本），然后按依赖顺序执行
  `bun publish`。registry 上已存在的版本会跳过，方便失败重跑。
- 本地检查发布内容：`bun run release:publish:dry`（只构建、打包和 dry-run，
  不上传）。

发布前需要在 GitHub 仓库配置：

- secret `NPM_TOKEN`：有 `@vultro` scope 发布权限的 npm Granular Access Token
  或 Automation Token；
- 可选 `TURBO_TOKEN` secret / `TURBO_TEAM` variable：复用远程缓存。

`packages/*` 是 npm 发布包，`apps/*` 与 `plays/*` 保持 `private: true`。
`.release/` 是发布临时目录，已在 `.gitignore` 中排除。

## 官方 Dashboard 兼容约定

Vultro 不自带 dashboard 页面；唯一的 dashboard 是 Convex 官方的
<https://dashboard-embedded.convex.dev/>，通过 `_system/frontend/*` 系统 UDF
与 `/api/shapes2`、`/api/json_schemas`、`/api/app_metrics/*`、`/api/usage`、
`/api/check_admin_key` 连接 Vultro。

- 系统 UDF 与系统接口默认只对 localhost 开放；非 localhost 请求必须配置
  `VULTRO_ADMIN_TOKEN`，并携带 `Authorization: Convex <token>`；
- 系统 UDF 的写操作（`addDocument` / `patchDocumentsFields` /
  `replaceDocument` / `deleteDocuments` / `clearTablePage`）必须 `await`
  `ctx.db.*`，否则 D1 异步事务下会出现「返回成功但数据没变」；
- Dashboard 的表编辑必须走真实事务和 schema 校验，不能直接绕过核心写入路径；
- 不允许把 admin token、身份 token 写入日志或长期持久化存储；
- 改动兼容层后要在真实浏览器里冒烟：打开官方 dashboard、连接本地
  deployment、浏览 / 编辑数据、运行函数。

## 提交约定

- 提交信息使用英文，格式为 `<type>: <summary>`，type 用清晰的前缀：
  `feat:` / `fix:` / `docs:` / `test:` / `refactor:`；
  例如 `feat: deploy dashboard to Cloudflare Workers`；
- 提交前确认 `bun run test` 与 `bun run typecheck` 通过；
- 不要把 `node_modules`、`.cloudflare`、`.wrangler`、`.dev.vars`、构建产物提交；
- 一次提交聚焦一个主题，避免把无关格式化混进功能提交。

## 禁止事项

- 不引入 `@concavejs/*`；
- 不删除或绕过 `packages/core` 的事务、schema 校验、系统 UDF 鉴权；
- 不把 `ctx.auth.getUserIdentity()` 的业务鉴权建立在未经验签的 JWT 上；
- 不在生产环境默认开放无 token 的系统 UDF / 官方 dashboard 兼容接口；
- 不在测试中依赖真实网络、真实 Cloudflare 账号或外部服务。
