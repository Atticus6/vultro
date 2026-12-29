# Vultro

Vultro is a self-hosted, Convex-compatible backend packaged as a single repository and single npm package. It provides the Convex engine, a Vite plugin, and a Cloudflare Durable Objects runtime without a monorepo or Nitro dependency.

## Features

- Convex-compatible queries, mutations, actions, schema, HTTP actions, crons, storage and realtime sync.
- Vite plugin `vultro/vite` that scans `convex/` and generates the function registry virtual module.
- Cloudflare Workers runtime using one SQLite Durable Object and R2 for files.
- `vultro codegen` CLI to generate `convex/_generated/`.

## Usage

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
import { handleVultroRequest, VultroDurableObject } from "vultro/cloudflare";

export { VultroDurableObject };

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/convex" || pathname.startsWith("/convex/")) {
      return handleVultroRequest(request, ctx.exports.VultroDurableObject);
    }
    return env.ASSETS.fetch(request);
  },
};
```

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

`devtools` 和 `prefix` 在同一个 `vultro()` 配置里；省略 `devtools` 等价于 `true`。插件在 Vite 的 development 模式向经过 HTML 转换的页面注入 DevTools。浮层可以查看 Convex WebSocket 活动、订阅、性能和日志，记录只保存在当前页面内存中。点击浮动按钮或使用 **Ctrl/Cmd+Shift+D** 打开。

- 设置默认位置和语言：`vultro({ devtools: { position: "top-left", locale: "zh" } })`。
- 关闭自动注入：`vultro({ prefix: "/convex", devtools: false })`。
- 仅接入前端：从 `vultro/devtools/vite` 导入 `vultroDevTools()`。
- HTML 不经过 Vite 转换的 SSR 框架，可在仅限开发的客户端入口使用 `vultro/devtools/client` 的 `initDevTools()`，在 Convex 客户端建立连接前挂载。

## Development

```bash
bun install
bun check
bun test
bun fmt --check
```
