# Vultro

Vultro is a self-hosted, Convex-compatible backend packaged as a single repository and single npm package. It provides the Convex engine, a Vite plugin, and a Cloudflare Durable Objects runtime without a monorepo or Nitro dependency.

## Features

- Convex-compatible queries, mutations, actions, schema, HTTP actions, crons, storage and realtime sync.
- Vite plugin `vultro/vite` that scans `convex/` and generates the function registry virtual module.
- Cloudflare Workers runtime using one SQLite Durable Object and R2 for files.
- `vultro codegen` CLI to generate `convex/_generated/`.

## Usage

通过 GitHub Release 安装预编译的 ESM 包：

```bash
bun add https://github.com/Atticus6/vultro/releases/latest/download/vultro.tgz
```

`convex` 是可选 peer 依赖。运行后端或使用 `vultro codegen` 的项目需要自行安装官方 SDK（`bun add convex@^1.52.0`）。

```ts
// vite.config.ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { vultro } from "vultro/vite";

export default defineConfig({
  plugins: [cloudflare(), vultro({ prefix: "/convex", devtools: true })],
});
```

```ts
// src/server.ts
import { routeVultroRequest, VultroDurableObject } from "vultro/cloudflare";

export { VultroDurableObject };

export default {
  async fetch(request, env, ctx) {
    const convex = routeVultroRequest(request, ctx.exports.VultroDurableObject);
    if (convex) return convex;
    return env.ASSETS.fetch(request);
  },
};
```

`virtual:vultro/config` 同时提供 `convexUrl` 给浏览器：用 `new URL(convexUrl, window.location.origin)` 解析。显式设置 `VITE_CONVEX_URL` 时只覆盖客户端连接地址，Worker 的 `prefix` 仍取插件配置。

### 按路径选择 Durable Object

```ts
vultro({ prefix: "/convex/:id" });
```

`id` 就是实例命名空间，无需另配 `namespace`。路径参数必须占满一个 URL 段；不同参数组合会进入独立的 DO，并隔离 SQLite、文件与上传令牌。静态 `/convex` 仍使用原有单例和文件。旧项目如果已经用显式 `namespace` 写入数据，可保留原配置继续访问原实例。

浏览器通过虚拟模块提供参数（例如来自已授权的应用路由）：

```ts
import { getConvexUrl } from "virtual:vultro/config";

const deploymentUrl = new URL(
  getConvexUrl({ id: "team-a" }),
  window.location.origin,
);
```

`getConvexUrl()` 和 `getConvexUrl({})` 会产生类型错误；缺少模板要求的键或参数值不合法也会在运行时报错。覆盖 `VITE_CONVEX_URL` 时，URL 的路径必须包含相同的参数名，如 `https://example.com/convex/:id`。开发时可将具体的部署地址（如 `http://localhost:5173/convex/team-a`）填入 Dashboard。路径仅用于实例路由；私有部署由宿主验证用户对该 ID 的访问权后再转发。

### Worker 内部调用 Engine 代理

```ts
import { getEngine } from "vultro/cloudflare";
import { api } from "./convex/_generated/api.js";

// 参数化挂载（/convex/:id）：先在应用层检查当前用户能访问该 ID。
const engine = getEngine(ctx.exports.VultroDurableObject, "team-a");
const todos = await engine.query(api.todos.list);
```

`engine.query`、`engine.mutation` 和 `engine.action` 从生成的 `api` 推导参数与返回值，并通过绑定直接调用对应的 DO。静态挂载使用 `getEngine(ctx.exports.VultroDurableObject)`；参数化挂载必须传入实例参数，可传入 `{ id: "team-a" }`，多段模板则提供所有同名键。缺少参数或值非法会在创建代理时抛错。代理按匿名客户端权限调用公开函数，不会携带当前 Worker 请求的用户身份。

如果应用已验证调用方拥有实例管理权限，可以在 Worker 中执行 `await engine.destroy()`。它通过 DO RPC 清空对应实例的 SQLite、KV、Alarm 和 R2 文件，并断开实时连接。同一实例下次访问会重新初始化。R2 清理失败时，实例会拒绝新调用，直到再次调用 `destroy()` 完成清理。
Cloudflare configuration must export the Durable Object and bind an R2 bucket:

```ts
// cloudflare.config.ts
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "my-app",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    exports: {
      default: exports.worker(),
      VultroDurableObject: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      VULTRO_R2: bindings.r2({ name: "my-app-files" }),
    },
  },
});
```

Run `bunx vultro codegen` after changing files in `convex/`.

## DevTools

`devtools` 和 `prefix` 在同一个 `vultro()` 配置里；省略 `devtools` 等价于 `true`。插件在 Vite 的 development 模式自动为标准 HTML 页面和 TanStack Start 客户端注入 DevTools，并在启动日志输出本地 Convex 对应的 Dashboard 链接。浮层可以查看 Convex WebSocket 活动、订阅、性能和日志，记录只保存在当前页面内存中。点击浮动按钮或使用 **Ctrl/Cmd+Shift+D** 打开。

- 设置默认位置和语言：`vultro({ devtools: { position: "top-left", locale: "zh" } })`。
- 关闭自动注入：`vultro({ prefix: "/convex", devtools: false })`。
- SSR 页面如果不经过 Vite 的 HTML 转换，不会自动注入浮层。

## 测试 Convex 函数

使用 `vultro/test` 创建隔离的 Bun SQLite 测试后端，无需启动 Worker 或 HTTP 服务。测试项目需要安装官方 `convex` SDK。

```ts
import { expect, test } from "bun:test";
import { createTestBackend } from "vultro/test";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

test("新增待办", async () => {
  const backend = createTestBackend({ schema, modules: { todos } });
  try {
    await backend.mutation("todos:add", { text: "编写测试" });
    expect(await backend.query("todos:list")).toHaveLength(1);
  } finally {
    await backend.close();
  }
});
```

`query`、`mutation` 和 `action` 可调用函数路径或 API 引用，包括 internal 函数。使用 `withIdentity(identity)` 切换测试身份，使用 `run(handler)` 在事务中准备测试数据。直接访问 `backend.runtime` 前先等待 `backend.ready`。

## Development

```bash
bun install
bun check
bun test
bun fmt --check
```

`bun run pack:release` 使用 Vite 生成 `dist/vultro.tgz`。发布时保留这个文件名，以便 `releases/latest/download/vultro.tgz` 始终指向最新正式版本。
