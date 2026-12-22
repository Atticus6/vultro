# Vultro / Convex Demo

[English](README.md)

可直接运行的 Todo 应用，展示 Convex Workflow、cron、Auth 和 HTTP actions。后端源码位于 `convex/`，由 `convex.json` 指定。

## 本地运行

安装工作区依赖后，从仓库根目录执行：

```bash
cd plays/demo
bun run dev
```

打开 <http://localhost:4000>。Nitro 将后端挂在 `http://localhost:4000/convex`，与 React 前端同源。只需要后端时，执行 `bun run dev:components`，默认监听 `http://127.0.0.1:3100`。

| 示例        | 入口                                                                             | 展示内容                                                           |
| ----------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Todo        | `todos:list`、`todos:add`、`todos:toggle`、`todos:remove`                        | 读写文档和实时刷新界面                                             |
| Workflow    | `workflow:start`、`workflow:status`、`workflow:list`                             | 官方组件执行查询和写入步骤，汇总待办                               |
| Cron        | `convex/crons.ts`、`workflow:startScheduled`                                     | 每小时 UTC 第 0 分钟启动相同的 Workflow；可以直接调用 wrapper 测试 |
| Auth        | `auth:signUpWithUsernamePassword`、`auth:signInWithUsernamePassword`、`users:me` | 用户名和密码登录，以及登录后查询                                   |
| HTTP action | Vite Demo 中的 `GET /convex/_http/demo/workflows`                                | 通过 HTTP 读取最近的工作流汇总                                     |

在 Vultro 中启用登录时，将 `CONVEX_CLOUD_URL` 设为含挂载前缀的后端公开地址（配置了 `/convex` 就包含它），并通过 `VULTRO_AUTH_PRIVATE_KEY` 提供 P-256 PKCS#8 私钥。独立本地后端的 `CONVEX_CLOUD_URL` 是 `http://127.0.0.1:3100`。注册和登录接收 `username` 和 `password`。将访问令牌交给客户端的 `setAuth`，或使用 `ConvexAuthProvider`，再调用 `users:me` 读取当前用户。

## 测试

在 `plays/demo` 运行：

```bash
bun run test
bunx playwright install chromium
bun run test:playwright
# 只跑一个运行时：
bun run test:playwright --project=node
```

Bun 测试使用 [`@vultro/test`](../../packages/test/README.zh-CN.md) 的隔离内存后端。Playwright 则启动真实的 Bun、Node.js 和本地 Cloudflare Worker（Miniflare）后端，验证浏览器会话之间的实时同步，以及通过 HTTP action 读取 Workflow 结果。

## 与官方 Convex 对照

在 `plays/demo` 执行 `CONVEX_AGENT_MODE=anonymous bun run dev:convex` 启动官方 Convex 本地后端；省略 `CONVEX_AGENT_MODE` 可使用项目已有的部署配置。在相同目录的另一个终端运行：

```bash
bunx convex run todos:add '{"text":"体验 Convex Workflow"}'
bunx convex run workflow:start '{}'
bunx convex run workflow:list '{}'
```

官方后端的 HTTP action 地址为 `<VITE_CONVEX_SITE_URL>/demo/workflows`。如果官方 CLI 更新了 `convex/_generated/`，切回 Vultro 时先运行 `bun run codegen`；如果 `.env.local` 仍指向官方部署，用 `VITE_CONVEX_URL=/convex bun run dev` 切回本地 Vultro。
