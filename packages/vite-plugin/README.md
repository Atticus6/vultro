# @vultro/vite-plugin

在 `convex/` 源码变化时自动运行 `vultro codegen` 的 Vite 插件。

`convex/_generated/` 是由 `vultro codegen` 根据当前模块与 schema 推导出来的：
新增一个函数文件、删除一个导出、或者在 `schema.ts` 里加一张表，都需要重新
生成，否则 TypeScript 与运行时都会看到过期的 API。这个插件把生成接进 Vite
dev server，省掉单独开一个 `vultro codegen --watch` 进程。

## 使用

```bash
bun add -d @vultro/vite-plugin
```

```ts
// vite.config.ts
import { vultro } from "@vultro/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    // 放在前面：dev server 启动时先完成一次生成
    vultro(),
    // ...其它插件
  ],
});
```

插件会自动：

- dev 启动时生成一次（`configureServer` 是 async，等生成结束后才开始服务）；
- 监听 `<root>/convex/`，在文件新增 / 修改 / 删除后防抖生成；
- 构建前再生成一次（可用 `build: false` 关闭）；
- 生成失败时只打印错误、不中断 dev server，下次保存继续尝试；构建失败则中断。

## 选项

| 选项              | 默认值                | 说明                                                |
| ----------------- | --------------------- | --------------------------------------------------- |
| `root`            | Vite `root`           | 项目根目录（包含 `convex/`）                        |
| `convexDir`       | `<root>/convex`       | `convex/` 目录，相对路径按 `root` 解析              |
| `staticApi`       | `false`               | 透传 `vultro codegen --static-api`                  |
| `staticDataModel` | `false`               | 透传 `vultro codegen --static-data-model`           |
| `typecheck`       | `false`               | 生成后是否跑类型检查（每次保存都跑会很慢）          |
| `debounceMs`      | `120`                 | watcher 事件合并窗口                                |
| `build`           | `true`                | 构建前是否生成一次                                  |
| `watch`           | `[]`                  | 额外监听的目录，例如 Convex components 的 `convex/` |
| `bunBinary`       | `VULTRO_BUN` 或 `bun` | Bun 可执行文件（子进程策略用）                      |
| `cliEntry`        | 自动解析              | 覆盖 CLI 入口，测试用                               |
| `strategy`        | `auto`                | `auto` / `api` / `process`，见下节                  |
| `configFile`      | `vultro.config.ts`    | 读取应用配置；传 `false` 关闭                       |
| `verbose`         | `false`               | 打印「生成文件已是最新」等细节                      |
| `onGenerated`     | —                     | 每次生成结束后的回调                                |
| `onError`         | —                     | 生成失败时的回调                                    |

> `runtime: "cloud"` 且使用自定义入口时，只有入口文件本身和 `convex/`
> 会触发 workerd 重载；入口 import 的其它依赖文件需要把所在目录显式
> 加入 `watch`，否则改完代码 workerd 仍运行旧产物。

## 执行策略：API 还是子进程

`@vultro/cli` 通过真实 `import()` 加载用户的 `convex/*.ts` 读取函数元数据，
所以能否复用进程内 API 完全取决于运行时能否让模块缓存失效：

- **Bun**：`import()` 的结果会登记在 `require.cache`，CLI 在加载前删除项目
  源码的缓存条目，下一次导入就会重新读取磁盘。插件默认在 Bun 下直接调用
  `generate()` API（`strategy: "auto"`），没有子进程启动开销。
- **Node**：ESM 缓存不暴露、也没有失效 API；同一进程里第二次 `import()`
  一定拿到旧模块（改文件、加查询参数都无效）。Vite 的配置加载器、
  `vite dev`、`vite build` 的配置加载器都运行在 Node 下，因此这时必须起独立的
  `bun vultro codegen` 子进程才能拿到干净的模块图。

两条路径输出同样的 `CodegenRunResult`，调用方不需要区分。可以用
`strategy: "api"` / `"process"` 强制指定（主要给测试和排障用）。

## 读取 vultro.config.ts 与编译期注入

`vite.config.ts` **不需要** import `vultro.config.ts`，插件会自己读取
`<root>/vultro.config.ts`（可用 `configFile` 改路径，传 `false` 关闭）：

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { vultro } from "@vultro/vite-plugin";

export default defineConfig({
  plugins: [vultro(), cloudflare()],
});
```

`@cloudflare/vite-plugin` 由应用自己安装，直接 `cloudflare()` 即可。Vultro
在 `configResolved` 阶段把该插件默认的 `.wrangler/state` 重定向到
`.vultro/state`（Miniflare 会再拼 `v3`），三个运行时的本地数据目录因此统一。

插件在 Vite `config` 钩子里完成三件事：

1. 用 `resolveVultroConfig()` 把用户配置归一化（`defineConfig` 只是恒等
   函数；默认值 / 运行时预设 / 路径解析都在 resolver 里，类似 Nitro 的
   `loadOptions`），再应用挂在结果上的不可枚举元数据：
   - `runtime`：`cloudflare` / `bun` / `node`；命令行可通过 `VULTRO_RUNTIME`
     覆盖（`vultro dev --bun`），优先级高于配置文件，默认 `node`；

- `convexDir`：codegen 与 watcher 使用的 `convex/` 目录；
  - `entryPath`：虚拟入口 `virtual:vultro/entry`（或自定义入口路径）；
  - `entryOptions`：传给 `createRuntime` 的 `prefix` / `docstore` 等选项；

2. 把 wrangler 配置合并上 Vultro 的 `run_worker_first` 路由，写到项目根目录
   的隐藏文件 `node_modules/.vultro/vultro-wrangler.jsonc`；
3. 设置 `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`，`cloudflare()` 在自己的
   `config` 钩子里读取它。

隐藏文件放在项目根目录而不是 `.wrangler/`，是因为 Cloudflare 插件按
**wrangler 配置文件所在目录**查找 `.dev.vars`；放到子目录会让根目录的
`.dev.vars` 失效。文件名刻意不叫 `wrangler.jsonc`。

最终部署配置仍然只在构建产物里：

```text
dist/play/wrangler.json
.wrangler/deploy/config.json   # wrangler deploy 的指针
```

`vultro({ config })` 仍然支持传入预先加载的配置对象（测试或特殊
运行方式），省略时才会读取文件。

`vultro.config.ts` 的 `runtime` 不是 `"cloudflare"` 时（例如 `"bun"`），插件会
移除 `@cloudflare/vite-plugin` 对象（自动挂载的和应用显式传入的 `cloudflare()` 都包括）上的全部钩子，让它在本次 Vite
生命周期里失效：同一个 `vite.config.ts` 既能构建 Cloudflare Worker，也能在
Bun 运行时下工作，不需要条件展开 Cloudflare 插件。

`runtime: "bun"` / `"node"` 的 dev 模式不会另起子进程，也不会创建 Unix
socket：

1. 生成 `node_modules/.vultro/bun-entry.ts` / `node-entry.ts`，只导出 runtime；
2. 通过 Vite 的 `ssrLoadModule` 在 dev server 进程内加载 runtime；
3. connect middleware 直接调用 `runtime.handle()`，WebSocket upgrade 复用
   Vite 自己的 `httpServer`；
4. 页面与 HMR 仍由 Vite 提供；convex 文件变化时只重新加载 runtime。

`runtime: "bun"` 需要 Vite 本身运行在 Bun 下，`play-bun` 的 dev 脚本使用
`vultro dev --bun`。

`runtime: "bun"` / `"node"` 的 `vite build` 与 Worker 构建对齐，产出两份：

```text
dist/client/          前端静态资源
dist/server/index.js  Bun / Node 服务端（API + dist/client 静态托管）
dist/server/assets/   服务端拆分 chunk
```

- `runtime: "bun"` → `@vultro/runtime-bun`（`Bun.serve` + `Bun.SQL`）；
- `runtime: "node"` → `@vultro/runtime-node`（`node:http` + `node:sqlite` + `ws`）；
- 服务端只包含当前运行时的适配层：Node 不会打包 `Bun.SQL` / `Bun.serve`，
  Bun 也不会打包 `node:sqlite` / `ws`；
- Custom Query 只执行已经 codegen / 构建好的 query，不在运行时执行任意
  源码，因此产物不需要 QuickJS 或额外的 `.wasm` 沙箱资产；
- dev 时两种运行时都直接挂在 Vite dev server 的 middleware 上，监听同一个
  HTTP 端口；不经过子进程、Unix socket 或反向代理。

部署后直接用 Bun 运行：

```bash
PORT=3000 VULTRO_DATA_DIR=.vultro bun dist/server/index.js
```

`PORT` / `HOST` / `VULTRO_DATA_DIR` 都在运行时读取，不会烘焙构建机路径。

Worker 入口不落盘：插件通过 `resolveId` / `load` 注入
`virtual:vultro/entry`，内容来自对 `convex/` 的静态扫描（schema、所有函数
模块、组件 manifest 放在 `node_modules/.vultro/`）。`convex/_generated/` 因此保持 Convex 标准
结构（api / dataModel / server / components），不会多出 `app.ts` / `worker.ts`。

新增 / 删除 `convex/` 文件后，插件会重启一次 dev server，让 Worker 环境
重新读取虚拟入口的 import 列表。

插件还会按 `entryOptions.prefix` 自动把 Vultro 的运行时路由（`/api/*`、
`/_dashboard*`、`/_storage/*`、`/_http*`、`/_sync/*`、`/health`、usage /
deployment / log stream 管理接口等）合并进 `worker.assets.run_worker_first`。
应用不需要在 `vultro.config.ts` 里手写这份列表，也不会因为漏写前缀路径
导致请求被 Assets 以 405 拦掉。

没有 `vultro.config.ts` 时完全按插件自己的 `root` / `convexDir` 选项工作。

## 注意

- 插件只负责「生成文件跟上源码」，不替代 `vultro check`（schema、类型、
  兼容性检查仍然在提交前跑）。
- `_generated/` 自身的文件变化会被忽略，不会触发递归生成。
- 生成的 `.d.ts` 变化不会触发浏览器刷新；`api.js` / `server.js` 变化会主动
  让 Vite 模块图失效，后续刷新由 Vite / `@cloudflare/vite-plugin` 处理。
