# @vultro/devtools

[English](README.md)

用于查看 Convex 客户端实时流量的页面内浮层。它在客户端建立连接前观察浏览器的 WebSocket 流量，并在 Shadow DOM 中展示请求、订阅、性能数据和日志。

## 启用浮层

[Nitro 模块](../nitro/README.zh-CN.md)默认在开发时注入托管浮层。仅使用 Vite 的前端可接入独立插件。如果两者同时使用，请在 Nitro 模块配置中设置 `devtools: false`，保留 `prefix` 等其他选项。

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { vultroDevTools } from "@vultro/devtools/vite";

export default defineConfig({
  plugins: [vultroDevTools({ position: "bottom-right", locale: "zh" })],
});
```

插件只在 Vite 的 `serve` 命令且模式为 `development` 时注入。`enabled: false` 可关闭。`position` 支持 `bottom-right`（默认）、`bottom-left`、`top-right` 和 `top-left`。`locale` 支持 `en` 和 `zh`；已保存的偏好优先，默认跟随浏览器。

## 查看会话

- **活动：**查看 query、mutation、action 和连接事件的参数、结果、错误及耗时；实时查询推送会显示为更新。
- **订阅：**查看当前订阅的参数、结果、更新次数和字节数。
- **性能和日志：**查看延迟分位数、慢调用、按函数统计的指标，以及关联到函数调用的日志。
- **设置：**管理录制、日志捕获、历史容量、模拟延迟和抖动、会话导入导出，以及界面语言。

点击浮动按钮或按 **Ctrl/Cmd+Shift+D** 打开，拖动按钮或面板标题可改变位置。**Ctrl/Cmd+K** 聚焦搜索，**Esc** 关闭详情或面板。活动和日志只保存在当前页面的内存中，默认上限 1,000 条。需要留存时可导出会话。

## 手动集成

在 Convex 客户端建立 WebSocket 前调用 `initDevTools`：

```ts
if (import.meta.env.DEV) {
  const { initDevTools } = await import("@vultro/devtools/client");
  initDevTools({ position: "bottom-right" });
}
```

客户端入口也导出 `DevToolsStore`、`decodeClientFrame`、`decodeServerFrame` 和 `observeWebSockets`，供自定义工具复用。[Dashboard 构建](../../apps/dashboard-self-hosted/README.zh-CN.md)会将此入口打包成独立的 `devtools.js`。

在仓库根目录运行 `bun run --filter @vultro/devtools test`。
