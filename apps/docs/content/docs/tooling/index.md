---
title: 工具与迁移
description: CLI、codegen、Vite 插件、测试后端、Dashboard 与跨运行时数据迁移的入口。
---

Vultro 的开发体验由几个独立工具组成：

| 工具             | 包                           | 用途                                                      |
| ---------------- | ---------------------------- | --------------------------------------------------------- |
| CLI              | `@vultro/cli`                | `codegen`、`check`、`dev`、`build`                        |
| Vite 插件        | `@vultro/vite-plugin`        | 监听 `convex/` 自动 codegen、注入入口、生成 wrangler 配置 |
| 测试后端         | `@vultro/test`               | 内存 SQLite 上运行真实 Runtime                            |
| 自托管 Dashboard | `apps/dashboard-self-hosted` | 连接任意 deployment 的管理界面                            |

## 推荐工作流

```bash
bun install
bun run codegen        # 生成 convex/_generated/
bun run check:backend  # schema / 模块 / 生成文件检查
bun run test           # 通过 Turbo 跑各包单元测试
bun run typecheck      # 通过 Turbo 跑各包 tsc
```

开发时也可以交给 Vite 插件：`convex/` 下文件变化后自动 codegen，不需要另开
进程。

## 迁移相关

- 同一运行时内：备份 `dataDir` 或 Cloudflare 状态目录；
- 跨运行时：使用 `DeploymentSnapshot`；
- 生产环境：外部 SQL（D1 / Postgres / MySQL）+ R2 / S3。

继续阅读：

- [CLI 与 codegen](/docs/tooling/cli)
- [Vite 插件](/docs/tooling/vite-plugin)
- [测试后端](/docs/tooling/test)
- [Dashboard](/docs/tooling/dashboard)
- [数据迁移](/docs/tooling/migration)
