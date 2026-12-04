---
title: Vite 插件
description: 监听 convex/ 自动 codegen、注入虚拟入口、生成 wrangler 配置与本地运行时子进程。
---

`@vultro/vite-plugin` 把 codegen 接进 Vite dev server，并在编译期注入运行时入口。

## 安装

```ts
// vite.config.ts
import { vultro } from "@vultro/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vultro()],
});
```

Cloudflare 运行时还需要应用自己安装 `@cloudflare/vite-plugin`，并用 Vultro
提供的默认选项（本地状态落在 `.vultro/state`）：

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { vultro } from "@vultro/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vultro(), cloudflare()],
});
```

插件会：

- dev 启动时生成一次（`configureServer` 是 async，等生成结束后才服务）；
- 监听 `<root>/convex/`，文件新增 / 修改 / 删除后防抖生成；
- 构建前再生成一次（可用 `build: false` 关闭）；
- 生成失败时只打印错误，不中断 dev；构建失败则中断。

## 选项

| 选项              | 默认值             | 说明                               |
| ----------------- | ------------------ | ---------------------------------- |
| `root`            | Vite root          | 项目根目录                         |
| `convexDir`       | `<root>/convex`    | `convex/` 目录                     |
| `staticApi`       | `false`            | 透传 `--static-api`                |
| `staticDataModel` | `false`            | 透传 `--static-data-model`         |
| `typecheck`       | `false`            | 生成后是否类型检查                 |
| `debounceMs`      | `120`              | watcher 合并窗口                   |
| `build`           | `true`             | 构建前是否生成                     |
| `watch`           | `[]`               | 额外监听目录，例如组件的 `convex/` |
| `strategy`        | `auto`             | `api` / `process`                  |
| `configFile`      | `vultro.config.ts` | 传 `false` 关闭                    |
| `verbose`         | `false`            | 打印细节                           |

## 执行策略

- **Bun**：`import()` 结果会登记在 `require.cache`，CLI 在加载前清理项目源码缓存，
  所以插件默认在进程内调用 `generate()`，没有子进程开销。
- **Node**：ESM 缓存无法失效，必须起独立的 `bun vultro codegen` 子进程才能拿到
  干净的模块图。

`strategy: "api"` / `"process"` 可以强制指定，主要用于测试与排障。

## 读取 vultro.config.ts

`vite.config.ts` 不需要 import 配置。插件自己读取 `<root>/vultro.config.ts`，
然后：

1. 归一化运行时、`convexDir`、入口路径与入口选项；
2. 把 wrangler 配置合并上 `run_worker_first` 路由；
3. 写到 `node_modules/.vultro/vultro-wrangler.jsonc`；
4. 设置 `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`。

隐藏文件放在项目根目录，是为了让 Cloudflare 插件继续找到根目录的 `.dev.vars`。

## 本地运行时

`runtime: "bun"` / `"node"` 的 dev 模式会：

1. 生成 `node_modules/.vultro/{bun,node}-entry.ts`；
2. 用 `bun --watch` / Node 子进程启动 API；
3. 通过 Unix socket 与 Vite 共用端口；
4. 页面与 HMR 仍由 Vite 提供；
5. dev server 关闭时清理子进程与 socket。

构建时产出 `dist/client` + `dist/server`，与 Cloudflare 构建对齐。
