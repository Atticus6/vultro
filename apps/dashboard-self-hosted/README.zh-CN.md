# Vultro Self-hosted Dashboard

[English](README.md)

连接 Vultro 或 Convex 兼容部署的自托管控制台，用于查看数据、运行函数、检查日志和 schema。应用使用 React、TanStack Router 和共享 UI，浏览器通过 HTTP 与 WebSocket 直接连接目标部署。Nitro 负责开发服务、静态资源和 Worker 产物。

## 本地运行

从仓库根目录启动 Demo 后端：

```bash
(cd plays/demo && bun run dev)
```

在另一个终端，从仓库根目录执行：

```bash
cd apps/dashboard-self-hosted
bun run dev
```

打开 <http://localhost:6790>，将 **Deployment URL** 填为 `http://localhost:4000/convex`。本地开发后端未配置 `CONVEX_ADMIN_TOKEN` 时可将 **Admin Key** 留空；已配置时填实际的管理密钥。开发服务的终端也会打印带部署地址的托管 Dashboard 链接。当前托管实例：<https://dashboard-embedded.vultro.app>。

## 功能

| 页面                 | 用途                                                         |
| -------------------- | ------------------------------------------------------------ |
| 首页                 | 查看部署健康、文档和文件统计，以及最近调用                   |
| Data                 | 浏览、筛选、创建和编辑表文档                                 |
| Functions、Schedules | 查看函数、参数校验定义，运行函数并检查调度和 cron            |
| Files                | 查看文件元数据和下载文件                                     |
| Logs、History        | 查看函数执行日志和文档写入记录                               |
| Schema               | 浏览字段、索引和表关系                                       |
| Settings             | 配置环境变量、组件、认证、集成及用量限制；可用内容取决于后端 |

Vultro 管理能力由后端提供，例如 `_system/frontend/*` 的系统函数。依赖 Convex Cloud 的部署暂停、云备份、OAuth 集成等功能受目标部署限制。

## 配置和嵌入

| 构建变量                          | 用途                                                        |
| --------------------------------- | ----------------------------------------------------------- |
| `VITE_DEPLOYMENT_URL`             | 预填部署地址                                                |
| `VITE_DEPLOYMENT_NAME`            | 在侧栏展示部署名称                                          |
| `VITE_ADMIN_KEY`                  | 预填管理密钥；会嵌入客户端构建，只适合本地使用              |
| `VITE_USE_CURRENT_DEPLOYMENT_API` | 设为 `"true"` 以尝试通过 `/api/current_deployment` 自动登录 |

本地也可以用 `?deploymentUrl=http://localhost:4000/convex` 预填地址。URL 支持 `adminKey` 参数，读取后会从地址栏移除；连接真实部署时建议在界面里输入密钥。Iframe 嵌入时，页面发送 `{ type: "dashboard-credentials-request" }`，父页面可回复 `{ type: "dashboard-credentials", deploymentUrl, adminKey, deploymentName? }`。

## 构建与部署

在应用目录运行：

```bash
bun run build
bun run preview
```

`cloudflare-module` preset 输出 `.output/public/` 的静态资源和 `.output/server/` 的 Worker 入口及 `wrangler.json`。部署脚本沿用仓库的 Wrangler 配置：先运行 `bun run deploy:dry` 检查产物，确认目标账户后用 `bun run deploy`。配置见 [`nitro.config.ts`](nitro.config.ts)，线上 Worker 名为 `vultro-dashboard-self-hosted`，使用 `dashboard-embedded.vultro.app/*` Worker route。

构建还生成 `.output/public/devtools.js`，线上地址是 <https://dashboard-embedded.vultro.app/devtools.js>，允许跨域加载。可用 `position` 和 `locale=en|zh` 查询参数设置初始位置和语言。独立接入方式见 [`@vultro/devtools`](../../packages/devtools/README.zh-CN.md)。

## 开发

- `src/routes/` 下的文件由 TanStack Router 生成路由树；共享页面组件来自 [`@vultro/dashboard-ui`](../../packages/dashboard-ui/README.zh-CN.md)，基础控件与主题来自 [`@vultro/ui`](../../packages/ui/README.zh-CN.md)。
- 语言包位于 [`src/lib/i18n/en.json`](src/lib/i18n/en.json) 和 [`src/lib/i18n/zh.json`](src/lib/i18n/zh.json)。添加文案时同步更新两者，并通过 `useI18n().t` 读取。语言偏好保存在 `localStorage`。
- `src/lib/agent.ts` 通过 `window.vultroAgent` 提供 `snapshot()`、`query()` 和 `act()`，支持的浏览器也可通过 WebMCP 使用这些工具。带 `data-agent-confirm` 的操作需要人工批准，`data-agent-secret` 用于标记可填入但不应被读取的值。

在应用目录运行 `bun run test` 和 `bun run typecheck`。
