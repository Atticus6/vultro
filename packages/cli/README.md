# @vultro/cli

`@vultro/core` 项目的命令行工具，参考 `@concavejs/cli` 的 `codegen` / `check`
工作流实现，但**不依赖任何 `@concavejs/*` 包**。

- [`codegen`](#codegen)：扫描 `convex/`，生成 `convex/_generated/`；
- [`check`](#check)：校验项目结构、schema、生成文件、兼容性告警与 TypeScript；
- [`dev` / `build`](#dev--build)：在项目根目录启动 Vite / 执行构建。

## 安装与运行

CLI 是 workspace 包，`apps/play` 已经把它加入 devDependencies：

```bash
bun install
cd apps/play
bun run codegen
bun run check:backend
```

也可以从仓库根目录运行：

```bash
bun run codegen
bun run check:backend
```

或直接调用入口：

```bash
bun packages/cli/src/index.ts codegen apps/play
bun packages/cli/src/index.ts check apps/play
```

## codegen

```bash
vultro codegen
vultro codegen --static-api --static-data-model
vultro codegen --typecheck enable
```

生成的文件：

| 文件                               | 作用                                                               |
| ---------------------------------- | ------------------------------------------------------------------ |
| `convex/_generated/server.js`      | 把 `query` / `mutation` / `action` 指向 `@vultro/core`             |
| `convex/_generated/server.d.ts`    | 使用官方 `QueryBuilder` / `MutationBuilder` / `ActionBuilder` 类型 |
| `convex/_generated/api.js`         | 运行时 `anyApi` 函数引用代理                                       |
| `convex/_generated/api.d.ts`       | 根据 `convex/` 模块生成 `api` / `internal` 类型                    |
| `convex/_generated/dataModel.d.ts` | 从 `convex/schema.ts` 生成 `DataModel` / `Doc` / `Id`              |

选项：

| 选项                  | 说明                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| `--static-api`        | 生成显式模块树，避免全局 `ApiFromModules` 在大型项目里做深层映射               |
| `--static-data-model` | 从 schema 直接生成表、字段、索引类型，而不是用 `DataModelFromSchemaDefinition` |
| `--typecheck <mode>`  | `enable`、`try`（默认）、`disable`；`enable` 时类型错误会让命令失败            |
| `--dir <path>`        | 指定项目目录；默认当前目录并自动向上查找 `convex/`                             |
| `--verbose`           | 显示未变化的文件                                                               |
| `--json`              | 输出机器可读结果                                                               |
| `--static`            | `--static-api` 的兼容别名                                                      |

`codegen` 只写内容发生变化的文件，不会因为 mtime 变化而重写。

## dev / build

```bash
vultro dev --port 8787
vultro dev --dir apps/play --host
vultro dev --bun
vultro build --cf
```

运行时优先级：**命令行 > `vultro.config.ts` > 默认 `node`**。

| CLI 选项 | 运行时         |
| -------- | -------------- |
| `--cf`   | `cloudflare`   |
| `--bun`  | `bun`          |
| `--node` | `node`（默认） |

CLI 会把选择写入 `VULTRO_RUNTIME` 环境变量，Vite 插件读取后覆盖配置里的
`runtime`。

- `dev` → `vite`
- `build` → `vite build`

运行时差异交给 `vultro.config.ts` 的 `runtime` 和 `@vultro/vite-plugin`：

- `cloudflare`：Worker + Durable Objects；
- `bun` / `node`：`dist/client` + `dist/server/index.js`。

CLI 只解释 `--dir` / `--help`，其余参数原样透传给 Vite（也支持 `--` 分隔）。

## check

```bash
vultro check
vultro check --json
vultro check --strict
vultro check --fix
vultro check --no-typecheck
```

检查项：

| ID           | 内容                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| `project`    | 找到 `convex/` 与项目根目录                                              |
| `modules`    | 加载 `convex/` 下的函数模块，报告加载失败                                |
| `schema`     | 表、索引字段是否存在、保留字段、search/vector 索引告警                   |
| `codegen`    | 比较磁盘上的 `_generated/` 与当前 schema / 模块是否一致                  |
| `advisories` | `@concavejs/*` 依赖、`httpAction`、`ctx.scheduler`、`ctx.storage` 等告警 |
| `typecheck`  | 运行 `bun check --no-script`                                             |

选项：

| 选项                                   | 说明                                               |
| -------------------------------------- | -------------------------------------------------- |
| `--json`                               | 输出 `{ contractVersion: 1, ok, checks, summary }` |
| `--fix`                                | 重新生成过期的 `convex/_generated/` 文件           |
| `--no-typecheck`                       | 跳过 TypeScript 检查                               |
| `--strict`                             | 把警告视为错误                                     |
| `--dir <path>`                         | 指定项目目录                                       |
| `--static-api` / `--static-data-model` | 强制按静态模式比较生成文件                         |

退出码：

- `0`：检查通过；
- `1`：存在错误（或 `--strict` 下的警告）；
- `2`：命令行参数错误。

## 实现说明

- 模块通过真实 `import()` 加载，读取函数对象上的 `_type` / `_visibility`
  元数据，因此不需要解析 TypeScript AST；
- `check` 默认只读，只有 `--fix` 会写文件；
- 生成文件带有 `vultro-codegen:` 标记，`check` 用它识别上次使用的是
  inference 还是 static 模式；
- 所有加载和校验逻辑都在 `src/` 下，测试使用 `bun:test` 和临时项目目录，
  不依赖真实 Cloudflare 账号或网络。
