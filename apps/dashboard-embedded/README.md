# dashboard-embedded

`@vultro/core` 的 Dashboard 前端。**纯前端**：没有 Worker、没有后端代码，
`vite build` 的 `dist/` 可以部署到静态托管。页面使用 History API 路由
（`/data`、`/logs` 等），静态主机必须把未知路径回退到 `index.html`；
例如 Cloudflare Workers Assets 使用 `not_found_handling = "single-page-application"`。

## 为什么单独做一个应用

- 核心包只保留 `/_dashboard/api/*`，不再内嵌 HTML / 本地页面；
- 前端可以独立部署、独立迭代，也可以用 iframe 嵌入到别人的产品里；
- 嵌入协议与 Convex 的 <https://dashboard-embedded.convex.dev/> 一致：
  iframe 发出 `dashboard-credentials-request`，宿主回复
  `dashboard-credentials`（`adminKey` / `deploymentUrl` / `deploymentName` /
  `visiblePages`），因此已经接入 Convex embedded dashboard 的宿主无需改协议。

## 开发

```bash
# 仓库根目录
bun install

# 1) 启动 play 后端（8787）
cd apps/play && bunx cf dev --port 8787

# 2) 另开终端启动 dashboard 前端（5174）
bun run dev:dashboard
```

打开 <http://localhost:5174/data?deploymentUrl=http://localhost:8787>。
核心不再提供 `/_dashboard` 本地页面，只保留 `/_dashboard/api/*`；
本应用就是唯一的 dashboard 页面（embedded page）。

也可以直接打开 <http://localhost:5174/>：默认连接 `http://localhost:8787`。

## 独立打开

- `?deploymentUrl=http://localhost:8787` 指定 deployment；
- 如果 deployment 配置了 `VULTRO_ADMIN_TOKEN`，页面会显示 admin key 登录框；
  key 只保存在当前标签页的 `sessionStorage`。

## 嵌入到宿主页面

```ts
const iframe = document.querySelector("iframe");

window.addEventListener("message", (event) => {
  if (event.data?.type !== "dashboard-credentials-request") return;

  iframe.contentWindow.postMessage(
    {
      type: "dashboard-credentials",
      adminKey: deployKey,
      deploymentUrl: "http://localhost:8787",
      deploymentName: "play",
      // 可选：只显示部分页面；空数组表示隐藏侧边栏
      visiblePages: ["data", "functions", "logs"],
    },
    "*",
  );
});
```

页面 key 与 Convex dashboard 对齐：
`health`、`data`、`functions`、`files`、`schedules`、`logs`、`history`、
`settings`。其中：
- `files` 对应 `ctx.storage`：上传、预览、下载、删除；
- `schedules` 对应 `ctx.scheduler`：查看 `runAfter` / `runAt` 任务、取消、
  立即执行；
- `history` 展示文档级 insert / update / delete 与 before/after 快照（最近
  20000 条）；部署快照 / 回滚尚未实现。

安全说明：凭据只会被 `window.parent`（或显式配置的 `parentOrigin`）发来的
消息接受；admin key 是 deployment 的完整权限，嵌入方需要自行确认是否安全。
核心侧只有在配置了 `adminToken` 时才允许任意前端来源跨域读取；本地未配置
token 时只允许 dashboard 前端自己的 origin。

## 构建

```bash
bun run build:dashboard   # 输出 apps/dashboard-embedded/dist
```

`dist/` 是纯静态文件。部署到 Cloudflare Pages / Workers Assets 后，把
后端环境变量 `VULTRO_DASHBOARD_ORIGINS` 设成该站点的 origin（逗号分隔），
允许它跨域访问 `/_dashboard/api/*`。
