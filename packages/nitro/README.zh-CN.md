# @vultro/nitro

[English](README.md)

在 Nitro 中运行项目的 `convex/`，支持 Bun、Node.js 和 Cloudflare Workers。模块发现函数、schema、组件配置、cron 定义和 HTTP actions，并将它们打包进 Nitro 服务端产物。应用可安装 `@vultro/nitro`；在本仓库开发时可声明 `"@vultro/nitro": "workspace:*"`。

## Nitro 和 Vite 接入

```ts
// nitro.config.ts
import { defineConfig } from "nitro";
import { vultroNitro } from "@vultro/nitro";

export default defineConfig({
  preset: "bun",
  modules: [vultroNitro({ prefix: "/convex" })],
});
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { nitro } from "@vultro/nitro/vite";

export default defineConfig({ plugins: [nitro()] });
```

使用 Bun 开发和构建时，执行 `bun --bun vite dev` 和 `bun --bun vite build`。使用 Node.js 时，当前 Nitro 依赖要求 22.22.0 或更新版本。非 Worker 模式下，开发服务跟随运行 Vite 的进程选择 SQLite 适配器；生产构建在 `bun` preset 下使用 Bun，在 `node-server` 下使用 Node.js。

`prefix` 省略时挂载到站点根路径。以 `/convex` 为例，健康检查是 `/convex/health`，HTTP action 在 `/convex/_http/` 下，WebSocket 同步使用 `/convex/api/:version/sync`。Vite 包装插件根据挂载路径（含 Nitro 的 `baseURL`）补充 `VITE_CONVEX_URL` 默认值，保留环境里显式配置的地址。创建 Convex 客户端前，在浏览器里将地址转为绝对 URL：

```ts
import { ConvexReactClient } from "convex/react";

const deploymentUrl = new URL(
  import.meta.env.VITE_CONVEX_URL,
  window.location.origin,
).href.replace(/\/+$/, "");
const convex = new ConvexReactClient(deploymentUrl);
```

开发时 Nitro 会打印 Dashboard 链接，并在后端健康检查成功后写入 `.vultro/agent/status.json`，供 `vultro mcp` 自动发现。开发 HTML 默认注入托管的 DevTools 脚本。通过 `vultroNitro({ prefix: "/convex", devtools: false })` 可关闭，也可改用[独立的 DevTools 插件](../devtools/README.zh-CN.md)。脚手架、独立后端构建和 MCP 见 [CLI 文档](../cli/README.zh-CN.md)。

## 存储与配置

| 配置                                          | 用途                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `CONVEX_SQLITE_PATH`                          | Bun/Node 的 SQLite 文件，默认 `.vultro/data/convex.sqlite`。设置 `:memory:` 使用临时数据库。        |
| `CONVEX_STORAGE_DIR`                          | Bun/Node 文件目录，默认 `<sqlite-path>.files`。内存数据库未显式配置时使用临时目录。                 |
| `CONVEX_URL`                                  | 生成文件上传和下载链接时使用的公开基础地址；省略则返回相对地址。运行时会拼接挂载前缀。              |
| `CONVEX_ADMIN_TOKEN`                          | Dashboard 和管理 API 使用的管理密钥。开发运行时可在未配置密钥时允许本机连接。                       |
| `CONVEX_CLOUD_URL`、`VULTRO_AUTH_PRIVATE_KEY` | 可选的 Convex Auth 配置，公开地址应包含挂载前缀，见 [Auth 示例](../../plays/demo/README.zh-CN.md)。 |

Cloudflare Workers 使用 `cloudflare-module` preset。模块补齐 Nitro 的 `$DurableObject` 绑定及 SQLite migration，默认添加名为 `VULTRO_R2` 的 R2 绑定，bucket 默认名为 `<worker-name>-files`。可用 `vultroNitro({ cloudflare: { r2Binding, r2Bucket } })` 覆盖绑定名和 bucket 名。HTTP 和 WebSocket 请求由 Durable Object 处理，文档和文件元数据保存在 SQLite，文件内容写至 R2。Cloudflare Pages 的构建产物无法自行提供后端所需的 Durable Object。

静态 cron 从应用根目录的 `convex/crons.ts` 读取。要调度组件中的任务，可先调度一个根应用注册的 mutation 或 action，再由它调用组件。

可运行的配置见 [Demo](../../plays/demo/README.zh-CN.md)。在仓库根目录运行 `bun run --filter @vultro/nitro test` 验证集成。
