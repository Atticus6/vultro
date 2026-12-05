---
title: CLI 与 codegen
description: vultro codegen / check / dev / build 的用法、生成文件与 CI 集成。
---

`@vultro/cli` 提供项目命令，不依赖任何 `@concavejs/*` 包。

## codegen

```bash
bun run codegen
# 根命令由 Turbo 编排，只在 @vultro/play-shared 执行；
# 底层等价命令：
bun packages/cli/src/index.ts codegen plays/play-shared
```

生成：

| 文件                                            | 作用                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| `convex/_generated/server.js`                   | 把 `query` / `mutation` / `action` 指向 `@vultro/core`               |
| `convex/_generated/server.d.ts`                 | 使用官方 `QueryBuilder` / `MutationBuilder` / `ActionBuilder` 类型   |
| `convex/_generated/api.js`                      | 运行时 `anyApi` 函数引用代理                                         |
| `convex/_generated/api.d.ts`                    | 根据 `convex/` 模块生成 `api` / `internal` 类型                      |
| `convex/_generated/dataModel.d.ts`              | 从 `convex/schema.ts` 生成 `DataModel` / `Doc` / `Id`                |
| `node_modules/.vultro/components.manifest.json` | 解析 `convex.config.ts` 的组件树（构建期产物；入口据此生成注册对象） |

选项：

| 选项                  | 说明                                       |
| --------------------- | ------------------------------------------ |
| `--static-api`        | 生成显式模块树，避免大型项目里深层类型映射 |
| `--static-data-model` | 从 schema 直接生成表 / 字段 / 索引类型     |
| `--typecheck <mode>`  | `enable` / `try`（默认）/ `disable`        |
| `--dir <path>`        | 指定项目目录                               |
| `--verbose`           | 显示未变化的文件                           |
| `--json`              | 输出机器可读结果                           |

codegen 只写内容发生变化的文件，不会因为 mtime 变化重写。

## check

```bash
bun run check:backend
vultro check --json --strict
vultro check --fix
```

检查项：

| ID           | 内容                                                      |
| ------------ | --------------------------------------------------------- |
| `project`    | 找到 `convex/` 与项目根目录                               |
| `modules`    | 加载函数模块并报告失败                                    |
| `schema`     | 表 / 索引字段是否存在、保留字段、search/vector 告警       |
| `codegen`    | 生成文件是否与当前 schema / 模块一致                      |
| `advisories` | `@concavejs/*` 依赖、`httpAction`、`ctx.scheduler` 等告警 |
| `typecheck`  | 运行 `bun check --no-script`                              |

退出码：`0` 通过，`1` 存在错误（或 `--strict` 下的警告），`2` 参数错误。

## dev / build

```bash
vultro dev --port 8787
vultro dev --dir plays/play-cloudflare --host
vultro dev --bun
vultro build --cf
```

运行时优先级：**命令行 > `vultro.config.ts` > 默认 `node`**。

| 选项     | 运行时         |
| -------- | -------------- |
| `--cf`   | `cloudflare`   |
| `--bun`  | `bun`          |
| `--node` | `node`（默认） |

CLI 会把选择写入 `VULTRO_RUNTIME`，Vite 插件读取后覆盖配置里的 `runtime`。
`dev` 调用 `vite`，`build` 调用 `vite build`；其余参数原样透传。

## CI

```bash
bun run codegen
git diff --exit-code -- plays/play-shared/convex/_generated
bun run check:backend
```

生成文件必须与源码一致；不一致说明有人改了 `convex/` 但忘记 codegen。
