# vultro

一个在 Cloudflare Durable Objects 上实现 **Convex 兼容后端** 的实验项目。

- 核心运行时：[`packages/core`](./packages/core)（`@vultro/core`）；
- 测试工具包：[`packages/test`](./packages/test)（`@vultro/test`，`bun:test` 内存后端）；
- 示例应用：[`apps/play`](./apps/play)（React + `convex/react` todo list + Convex 风格的 `convex/` 函数）；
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

## 测试

```bash
bun test              # packages/core + packages/test 的全部 bun:test 单元测试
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
- [play 应用](./apps/play)
