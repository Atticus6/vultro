# vultro

一个在 Cloudflare Durable Objects 上实现 **Convex 兼容后端** 的实验项目。

- 核心运行时：[`packages/core`](./packages/core)（`@vultro/core`）；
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

用官方 Convex 客户端验证：

```bash
cd apps/play
bun scripts/e2e.ts
```

## 测试

```bash
bun test              # 单元测试（packages/core/test）
bun run typecheck     # 生成 Cloudflare 类型后做全仓 TypeScript 检查
```

## 文档

- [核心架构与兼容性说明](./packages/core/README.md)
- [play 应用](./apps/play)
