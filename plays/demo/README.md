# Vultro / Convex 组件 Demo

Todo、Workflow、Cron 和 Auth 示例都位于 `convex/`，由 `convex.json` 指定。

## 使用 Vultro 验证官方组件

```bash
cd plays/demo
bun run test
```

测试使用 `@vultro/test` 的隔离内存后端，执行官方组件的工作流、认证和会话逻辑。使用 `bun run dev:components` 可启动 Vultro 独立后端，默认监听 `http://127.0.0.1:3100`。如需启用登录，在启动前设置 `CONVEX_CLOUD_URL=http://127.0.0.1:3100`（有挂载前缀时要包含前缀），并通过环境变量 `VULTRO_AUTH_PRIVATE_KEY` 提供 P-256 PKCS#8 私钥。

## Playwright 运行时矩阵

```bash
cd plays/demo
bunx playwright install chromium
bun run test:playwright
# 只跑一个运行时：bun run test:playwright --project=node
```

测试用真实的 `vultro dev` 分别启动 Bun、Node.js 和本地 Cloudflare Worker（Miniflare），再加载同一个 Demo 前端。用例验证两个浏览器会话之间实时同步待办变更，以及官方 Workflow 完成后可通过 HTTP action 读到汇总。运行时数据和构建缓存放在临时目录，测试结束后清理。

## 使用官方 Convex 比对行为

```bash
cd plays/demo
CONVEX_AGENT_MODE=anonymous bun run dev:convex
```

这会启动官方 Convex 本地后端，并生成 `convex/_generated/`。如果已经有 Convex 部署，可以去掉 `CONVEX_AGENT_MODE=anonymous`，使用项目已有的部署配置。

| 示例                                                   | 入口                                                                             | 行为                                                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [Workflow](https://www.convex.dev/components/workflow) | `workflow:start`、`workflow:status`、`workflow:list`                             | 官方组件运行查询和写入两个步骤，记录最新待办的汇总；`status` 接收 `{ "id": "<Workflow ID>" }` |
| Cron                                                   | `crons.ts`                                                                       | 每小时 UTC 第 0 分钟启动同一个 Workflow。可手动调用 `workflow:startScheduled` 验证入口        |
| [Convex Auth](https://www.convex.dev/components/auth)  | `auth:signUpWithUsernamePassword`、`auth:signInWithUsernamePassword`、`users:me` | 官方 Auth、Password 和 Username 组件维护凭据与会话；`users:me` 在匿名时返回空值               |
| HTTP action                                            | `<VITE_CONVEX_SITE_URL>/demo/workflows`                                          | 返回最近的待办汇总                                                                            |

保持 Convex 后端运行，在另一个终端执行：

```bash
cd plays/demo
bunx convex run todos:add '{"text":"体验官方 Workflow"}'
bunx convex run workflow:start '{}'
bunx convex run workflow:list '{}'
```

认证接口可用 Convex 客户端调用：注册和登录接收 `{ username, password }`。将登录结果中的访问令牌交给客户端的 `setAuth`（或官方 `ConvexAuthProvider`），再调用 `users:me` 可读到当前用户。结果中的会话令牌不要写入项目文件。

如果官方 Convex CLI 更新了生成文件，切回 Vultro 时先运行 `bun run codegen`。若 `.env.local` 已写入官方 `VITE_CONVEX_URL`，使用 `VITE_CONVEX_URL=/convex bun run dev` 将原有 Todo 页面指向 Vultro。
