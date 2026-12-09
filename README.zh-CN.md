# vultro

[![CI](https://github.com/Atticus6/vultro/actions/workflows/ci.yml/badge.svg)](https://github.com/Atticus6/vultro/actions/workflows/ci.yml)

[English](./README.md) | **简体中文**

Vultro 是一个实验性的 **Convex 兼容后端运行时**，内核与平台解耦。同一份
`convex/` 业务函数、schema 和 Convex 客户端代码，可以运行在 Cloudflare
Durable Objects、Bun 或 Node.js 上。

- 保留 `convex/server`、`convex/values`、`convex/react` 与
  `convex/_generated/*` 官方导入路径；
- 运行时可选：Cloudflare Workers、Bun、Node.js，或自定义服务器；
- 文档存储与文件存储可独立选择：SQLite / D1 / Postgres / MySQL，
  R2 / S3 / 本地文件夹；
- 不依赖任何 `@concavejs/*` 包。

## 快速开始

需要 [Bun](https://bun.sh) 1.4+（`node` 运行时需要 Node.js 22.5+）。

创建新项目：

```bash
bunx @vultro/cli@latest create my-app --template todo --runtime node --install
cd my-app
bun run dev
```

其他运行时与模板：

```bash
# Bun 运行时
bunx @vultro/cli@latest create my-app --runtime bun --install

# Cloudflare Workers / Durable Objects
bunx @vultro/cli@latest create my-app --runtime cloudflare --install

# 只有后端与静态说明页的 minimal 模板
bunx @vultro/cli@latest create my-app --template minimal --install
```

给已有 Convex / Vite 项目添加 Vultro（不会覆盖已有 `convex/` 函数）：

```bash
bunx @vultro/cli@latest init --runtime node
```

`init` 会补齐 `vultro.config.ts`、缺失的 `vite.config.ts`、空项目所需的
`convex/` starter、`package.json` 依赖与脚本、缺失的 `tsconfig.json` 和
`.gitignore` 条目。

## CLI

| 命令 | 说明 |
| --- | --- |
| `vultro create [dir]` | 创建新项目（`minimal` 或 `todo`） |
| `vultro init [dir]` | 给已有项目添加 Vultro |
| `vultro codegen` | 生成 `convex/_generated` 类型 |
| `vultro check` | 校验 schema、生成文件、兼容性告警与 TypeScript |
| `vultro dev` | 启动 Vite dev server 与所选运行时 |
| `vultro build` | 构建客户端 / 服务端或 Cloudflare Worker 产物 |
| `vultro mcp` | 把运行中的后端暴露为 MCP server |

CLI 已支持中英文国际化：

- 默认语言：**英文**
- 中文：`vultro --lang zh ...` 或 `VULTRO_LANG=zh`
- 显式英文：`vultro --lang en ...` 或 `VULTRO_LANG=en`

```bash
vultro --lang zh create my-app --install
VULTRO_LANG=zh vultro check
```

## 包结构

| 包 | 作用 |
| --- | --- |
| [`@vultro/core`](./packages/core) | 平台无关内核：事务、查询、索引、同步、HTTP API、官方 dashboard 兼容层 |
| [`@vultro/runtime-cf`](./packages/runtime-cf) | Cloudflare Workers + Durable Objects 适配层 |
| [`@vultro/runtime-bun`](./packages/runtime-bun) | `Bun.serve` + `Bun.SQL` 适配层 |
| [`@vultro/runtime-node`](./packages/runtime-node) | `node:http` + `node:sqlite` + `ws` 适配层 |
| [`@vultro/runtime-cloud`](./packages/runtime-cloud) | 基于 `workerd` 的自托管 Cloud 运行时 |
| [`@vultro/cli`](./packages/cli) | 脚手架、codegen、检查、dev/build、MCP |
| [`@vultro/vite-plugin`](./packages/vite-plugin) | Vite 集成、自动 codegen 与运行时 dev 代理 |
| [`@vultro/devtools`](./packages/devtools) | 开发期浮层：实时查看查询、mutation、日志与性能 |
| [`@vultro/test`](./packages/test) | `bun:test` 内存后端测试工具 |
| [`@vultro/ui`](./packages/ui) | shadcn + Tailwind v4 组件 |
| [`@vultro/storage-r2`](./packages/storage-r2) | R2 文件存储 |
| [`@vultro/storage-s3`](./packages/storage-s3) | S3 / MinIO 文件存储 |
| [`@vultro/storage-local`](./packages/storage-local) | 本地文件夹文件存储 |
| [`@vultro/docstore-sqlite`](./packages/docstore-sqlite) | SQLite 文档存储 |
| [`@vultro/docstore-d1`](./packages/docstore-d1) | D1 文档存储 |
| [`@vultro/docstore-postgres`](./packages/docstore-postgres) | Postgres 文档存储 |
| [`@vultro/docstore-mysql`](./packages/docstore-mysql) | MySQL / TiDB 文档存储 |

## 运行时能力

- Convex 风格文档数据库：事务、schema 校验、普通索引、搜索索引、向量索引；
- 与 `convex/react` 和官方 Convex 客户端兼容的 WebSocket 实时同步；
- `ctx.db`、`ctx.storage`、`ctx.scheduler`、`ctx.auth` 与 HTTP actions；
- `convex/crons.ts` 周期任务，Cloudflare 走 Durable Object alarm，
  Bun / Node 走 `setTimeout`；
- Convex components：独立的表 / 文件 / 计划任务命名空间，支持嵌套
  `parent.child` 组件；
- Deployment 快照（创建 / 下载 / 恢复 / 导入）与文档历史；
- 官方 embedded Convex dashboard 兼容层（`_system/frontend/*`、
  `/api/shapes2`、`/api/app_metrics/*`、`/api/usage`）；
- 自托管 dashboard：[`apps/dashboard-self-hosted`](./apps/dashboard-self-hosted)。

## 仓库开发

```bash
bun install
```

运行示例应用：

```bash
cd plays/play-cloudflare && bun run dev   # http://localhost:8787
cd plays/play-bun && bun run dev          # http://localhost:8788
cd plays/play-node && bun run dev         # http://localhost:8789
```

完整校验流程：

```bash
bun run codegen
bun run check:backend
bun run typecheck
bun run test
bun run build
```

批量命令由 Turbo 编排（`turbo.json`）；单包任务使用
`bunx turbo run <task> --filter=<package>`。多包共享依赖版本写在根
`package.json` 的 `catalog` 中，包内使用 `"catalog:"`。

发布新版本：

```bash
bun run release:patch   # 或 release:minor / release:major
```

`bumpp` 会更新版本、提交、打 tag 并 push。tag 触发
[Release workflow](./.github/workflows/release.yml)：测试通过后用 Vite
构建 JS、用 `tsc` 生成 `.d.ts`，把 `.release/` 中的产物发布到 npm。
需要先配置仓库 secret `NPM_TOKEN`。

## 文档

- [文档源码](./apps/docs/content/docs)——总览、核心、Cloudflare、Bun、Node、
  CLI、dashboard 与迁移指南；
- [CLI 参考](./apps/docs/content/docs/tooling/cli.md)；
- [核心架构](./packages/core/README.md)；
- [Vite 插件](./packages/vite-plugin/README.md)。
- [DevTools 浮层](./packages/devtools/README.md)。

文档站是 `apps/docs` 下的 Vite + React + TanStack Router SSG 应用。
