# vultro

一个在 Cloudflare Durable Objects 上实现 **Convex 兼容后端** 的实验项目。

- 核心运行时：[`packages/core`](./packages/core)（`@vultro/core`）；
- 测试工具包：[`packages/test`](./packages/test)（`@vultro/test`，`bun:test` 内存后端）；
- CLI：[`packages/cli`](./packages/cli)（`@vultro/cli`，生成 `convex/_generated/` 并做项目检查）；
- UI 组件：[`packages/ui`](./packages/ui)（`@vultro/ui`，shadcn + Tailwind v4）；
- 示例应用：[`apps/play`](./apps/play)（React + `convex/react` todo list + Convex 风格的 `convex/` 函数，并直接使用 `@vultro/ui`）；
- 目标：用 Durable Object 自己实现 Convex 的文档存储、事务、查询、action 与实时订阅；
- **0 依赖 `@concavejs/*`**。

## 快速开始

```bash
bun install
cd apps/play
bunx cf dev --port 8787
```

打开 <http://localhost:8787/> 可以看到一个 **React + `convex/react` 的 Todo List**。
它使用 `useQuery` 实时订阅 Durable Object 中的 `todos` 表，`useMutation`
执行增删改，并带有乐观更新。

打开 <http://localhost:8787/_dashboard> 可以使用内置的本地 Dashboard：
浏览/搜索/编辑表数据、运行 query / mutation / action、查看 Schema、执行日志
和分析数据。Dashboard 默认只允许 localhost 访问；生产环境可设置
`VULTRO_ADMIN_TOKEN` 或只读模式。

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
