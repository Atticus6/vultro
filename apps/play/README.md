# play

用 `@vultro/core` 在 Cloudflare Durable Objects 上运行一个 Convex 兼容后端，
并通过 React + `convex/react` 实现一个实时 Todo List。

## 结构

```text
apps/play
├── index.html                React 页面入口
├── cloudflare.config.ts      声明 VultroDO / VultroSyncDO 与静态资源
├── convex/
│   ├── schema.ts             messages / todos 表 + 索引
│   ├── messages.ts           send / list（最小后端示例）
│   ├── todos.ts              Todo List 的 query / mutation
│   └── e2e.ts                端到端测试辅助函数
├── scripts/e2e.ts            官方 Convex 客户端验收脚本
└── src/
    ├── App.tsx               Todo List UI（useQuery / useMutation / 乐观更新）
    ├── client.tsx            ConvexProvider + ConvexReactClient
    ├── index.ts              createRuntime + 导出 DO / Worker
    └── styles.css            Todo List 样式
```

## 本地运行

```bash
bun install
cd apps/play
bunx cf dev --port 8787
```

- Todo List：<http://localhost:8787/>
- 健康检查：<http://localhost:8787/health>

页面会通过 WebSocket 连接 `/api/<version>/sync`。`useQuery(api.todos.list)`
会自动订阅 `todos` 表；任何 mutation 提交后，SyncDO 都会重新执行订阅并
把结果推回 React。

## 验收

```bash
# 另开一个终端
cd apps/play
bun scripts/e2e.ts
```

脚本会使用官方 `ConvexHttpClient` 与 `ConvexClient` 验证：

- HTTP query / mutation / action；
- WebSocket 实时订阅与多连接广播；
- WebSocket mutation / action；
- `ConvexError` 的结构化 `errorData`；
- internal 函数在 HTTP 与 WebSocket 上都被拒绝；
- 参数校验错误能正确回传；
- Todo 的 add / list / toggle / updateText / clearCompleted / remove。

## 部署

```bash
cd apps/play
bunx cf build
bunx cf deploy
```

需要已登录 Cloudflare 账号。`VultroDO` / `VultroSyncDO` 会自动创建为
SQLite-backed Durable Object；React 静态资源由 Cloudflare Assets 提供。
