# dashboard-self-hosted

Vultro 的自托管 Dashboard：连接任意 Vultro / Convex 兼容部署，浏览数据、
运行函数、查看日志与 schema。

参考 Convex 官方的
[`dashboard-self-hosted`](https://github.com/get-convex/convex-backend/tree/main/npm-packages/dashboard-self-hosted)，
但实现换成：

- **TanStack Router 文件路由**：`src/routes/**` 自动生成 `routeTree.gen.ts`；
- **`@vultro/ui`**：共享的 shadcn 组件与 Tailwind v4 主题；
- **官方 shadcn Sidebar / Chart**：侧边栏支持 icon 收起、移动端 Sheet、⌘/Ctrl+B；
  Health 图表使用 `ChartContainer` + Recharts；
- **纯 SPA**：不依赖 Next.js，也不自带后端；通过 HTTP + WebSocket 连接
  用户在登录页填写的 deployment。

## 快速开始

```bash
# 先在另一个终端启动一个 Vultro 部署
cd plays/play-cloudflare
cp .dev.vars.example .dev.vars       # 本地免 token 登录所需（已 gitignore）
bun run dev                          # http://localhost:8787/v1

# 再启动 dashboard
cd apps/dashboard-self-hosted
bun run dev                          # http://localhost:6790
```

登录信息：

| 字段           | 本地示例                                         |
| -------------- | ------------------------------------------------ |
| Deployment URL | `http://localhost:8787/v1`                       |
| Admin Key      | 本地开发可填任意值（系统接口对本机连接直接放行） |

也可以用 URL 参数自动登录（参数读取后会从地址栏移除）：

```text
http://localhost:6790/?deploymentUrl=http://localhost:8787/v1&adminKey=dev-key
```

## 部署（Cloudflare Workers）

线上地址：<https://dashboard-embedded.vultro.app>

- 配置：[`cloudflare.config.ts`](./cloudflare.config.ts)，Worker 名 `vultro-dashboard`，
  静态资产来自 `dist/`；
- 账号通过环境变量 `CLOUDFLARE_ACCOUNT_ID` 指定（不要写进仓库），例如
  `CLOUDFLARE_ACCOUNT_ID=<account-id> bun run deploy`；
- 部署命令：`bun run deploy`（`vite build` + `cf deploy dist`），先用
  `bun run deploy:dry` 干跑确认产物；
- 域名与优选：
  - **规则层**：Worker 路由 `dashboard-embedded.vultro.app/*`（zone `vultro.app`），
    由 `cloudflare.config.ts` 的 `triggers.fetch` 声明，部署时自动生效；
  - **解析层**：DNS 里一条**灰云** CNAME `dashboard-embedded` → `cdn.vultro.app`，
    让国内访客走 cdn.vultro.app 背后的优选边缘 IP；
  - 不要把该域名改成 Cloudflare「自定义域」（橙云），否则解析重新由 Cloudflare
    接管，优选失效；
- 回滚：`cf workers deployments list --worker vultro-dashboard` 找上一版本回滚；
  需要彻底下线时先删 Worker 路由，再删 DNS 记录。

## 页面

| 路由         | 内容                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------- |
| `/`          | 部署健康状态、表 / 函数 / 文档 / 文件数量、最近调用统计                                     |
| `/data`      | 表选择、分页浏览、字段筛选、JSON 编辑、批量删除、清空表、新建表                             |
| `/functions` | 按组件 / 模块浏览函数，查看参数 validator 并直接运行；调度任务与 crons                      |
| `/files`     | `ctx.storage` 文件元数据与下载                                                              |
| `/logs`      | 轮询 `/api/app_metrics/stream_function_logs`，支持搜索 / 暂停 / 展开详情                    |
| `/history`   | 文档写入历史与日期过滤                                                                      |
| `/schema`    | 表、字段、索引与 `/api/json_schemas`                                                        |
| `/settings`  | General / Environment Variables / Components / Authentication / Integrations / Usage Limits |

设置页的「新建限额」会直接写入部署的 `_vultro_usage_limits` 表；
Custom Domains / Project Settings / Project Usage 读取 Vultro 的
`_system/frontend/*` 与平台设置接口。Convex Cloud 专属能力（真正的
deployment 暂停、OAuth provider、云备份 / 集成）在 self-hosted 里没有
对应后端，页面会明确说明能力边界。

文件上传与调度依赖核心新增的系统 UDF：

- `_system/frontend/fileStorageV2:generateUploadUrl` / `deleteFiles`；
- `_system/frontend/scheduler:schedule` / `cancel` / `cancelAll`。

## 环境变量

构建 / 运行时可选：

| 变量                              | 用途                                               |
| --------------------------------- | -------------------------------------------------- |
| `VITE_DEPLOYMENT_URL`             | 默认部署地址                                       |
| `VITE_ADMIN_KEY`                  | 默认 admin key（只写入 sessionStorage）            |
| `VITE_DEPLOYMENT_NAME`            | 侧边栏展示名                                       |
| `VITE_USE_CURRENT_DEPLOYMENT_API` | `"true"` 时尝试 `/api/current_deployment` 自动登录 |

也支持 iframe 嵌入：dashboard 会向父窗口发送
`{ type: "dashboard-credentials-request" }`，父窗口回复
`{ type: "dashboard-credentials", deploymentUrl, adminKey, deploymentName? }`。

## 构建

```bash
bun run build        # dist/
bun run preview
```

产物是静态文件，可以放到任意静态托管；它不需要 Worker 或数据库。由于使用
浏览器 history 路由，静态托管需要把未知路径回退到 `index.html`
（Cloudflare Assets 用 `not_found_handling: "single-page-application"`）。

## 国际化

Dashboard 内置中文 / 英文两套界面，语言在侧边栏底部或登录页右上角切换，
选择写入 `localStorage`（`vultro.dashboard.locale`），未选择时按浏览器语言
自动判断。

- 词条分别在 [`src/lib/i18n/en.json`](./src/lib/i18n/en.json) 与
  [`src/lib/i18n/zh.json`](./src/lib/i18n/zh.json)；
- `TranslationKey` 由 `en.json` 的 key 自动推导，`t("…")` 写错 key 会在
  类型检查阶段报错；
- `zh.json` 被约束为 `Record<TranslationKey, string>`，漏翻同样编译失败；
- 占位符使用 `{name}`，通过 `t("key", { name })` 插值。

新增文案时先加英文 key，再补中文翻译，最后在组件里使用 `useI18n().t`。

## 测试

```bash
bun test             # 纯函数：URL / schema 解析 / 格式化
bun run typecheck
```

UI 冒烟建议在真实浏览器里跑一遍：登录、Data 新增 / 编辑、Functions 运行、
Logs 轮询、Settings 限额创建 / 删除。
