# vultro 项目约定

Convex 兼容、跑在 Cloudflare 上的自托管平台。Bun workspaces + Turbo 的 monorepo：
`packages/core` 是平台无关的内核，`apps/dashboard` 是控制台前端 + 一个 workerd 后端。

> 全局规则（Bun、Cloudflare CLI、注释风格、bun fmt 配置）见 `~/.config/opencode/AGENTS.md`；
> 本文件只写本项目自己的东西，冲突时以本文件为准。

## 1. 目录

| 路径                                    | 说明                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `apps/dashboard/src`                    | 控制台前端：TanStack Router（文件路由）+ Vite + Tailwind                                                         |
| `apps/dashboard/backend/index.ts`       | 控制台自己的 Worker（dev / preview / 线上都是它）                                                                |
| `apps/dashboard/vite-plugin-workerd.ts` | 把后端跑在 workerd 上的 Vite 插件（本项目核心基建）                                                              |
| `packages/core`                         | `@vultro/core`：Convex 兼容内核（函数注册、事务、查询构造器、同步、HTTP API），SQL / KV / WebSocket 都是注入接口 |
| `packages/shared`                       | `@vultro/shared`：跨端纯函数，**禁止**引入 React / DOM / binding / i18n                                          |
| `packages/test`                         | `@vultro/test`：内存版 `bun:sqlite` 测试后端                                                                     |
| `Dockerfile` / `docker-compose.yml`     | 多阶段构建 + workerd 运行镜像                                                                                    |
| `DESIGN.md`                             | 控制台设计系统（颜色 / 字体 / 页面模式 / Convex Dashboard 对齐）                                                 |

旧完整实现（参考语义与页面细节时以它为准）：`/Users/atticus/projects/vultro-back`。

## 2. 命令

```bash
bun install
bun run dev            # turbo：dashboard dev（Vite :3000，workerd 同端口）
bun run test           # turbo：format → typecheck → test
bun run typecheck      # bun check
bun run format:check
bun run build          # turbo：dashboard build（client + server 两个阶段）

cd apps/dashboard
bun run dev            # Vite :3000；/_vultro /api /_storage /health 转发给 workerd
bun run build          # dist/client + dist/server/{index.js,workerd.capnp}
bun run preview        # workerd serve dist/server/workerd.capnp --experimental（:8787）
bun run generate-routes
```

## 3. 必须遵守

- 只用 Bun：`bun install/test/check/fmt`；不引入 Prettier / ESLint / tsc，不跑 `tsc`。
- 格式化用 `bun fmt`：根与 `apps/dashboard` 各有一份 `bunfig.toml`（后者 90 列）。
  生成物已在 `ignorePatterns` 里（`routeTree.gen.ts`、`.workerd/`、`data/`、`dist/`），不要手改生成物。
- workspace 依赖一律 `catalog:`，版本只写在根 `package.json` 的 `workspaces.catalog`。
- Turbo 任务图：`test` → `typecheck` → `format`（`format` 不缓存）。
- 注释 / 文档 / 提交信息用中文；提交格式 `类型: 描述`（`feat:`、`fix:`、`build:`、`docs:`……）。
- 不提交账号 ID、邮箱、token；Cloudflare 操作用 `cf` CLI，部署消息用 `--message`。
- 不要引 TanStack Devtools（已明确去掉）；前端只保留 router / react / tailwind 这套。

## 4. workerd 插件（`vite-plugin-workerd.ts`）

三种模式，行为都要保住：

| 模式    | 行为                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| dev     | rolldown 打包 `backend/index.ts` → workerd 子进程（**系统分配的回环端口**）；Vite 中间件在**同一个端口**转发 `paths`（默认 `/_vultro`、`/api`、`/_storage`、`/health`），包含 WebSocket upgrade；改 `backend/` 自动重建重启，Vite HMR 不受影响 |
| build   | 静态资源 → `dist/client`（Vite client 构建）；Worker → `dist/server/index.js`（Vite SSR 构建，日志里是第二个 `building ssr environment` 阶段）；再生成 `dist/server/workerd.capnp`                                                             |
| preview | 不是 `vite preview`，而是 `workerd serve dist/server/workerd.capnp --experimental`，静态资源与 Worker 由 workerd 的 assets 服务在同一端口提供                                                                                                  |

关键实现细节，改动时不要退回去：

- capnp 里 socket 写 `127.0.0.1:0`（dev，内部端口）或 `127.0.0.1:8787`（产物），容器里用 `--socket-addr http=*:8787` 覆盖。
- 模块名必须是 bundle 内相对路径（`basename`），`embed` 才是读文件路径（不能把 `../` 放进 `name`）。
- assets 服务、`/workerd/kv.js` 这类 bundled 模块、DO `localDisk` 都是 workerd 实验特性 → 启动必须带 `--experimental`。
- KV 绑定链路：`kvNamespace` 只把操作转成 HTTP 请求，真正的实现在 workerd 自带 `/workerd/kv.js`（SQLite 支撑的 `KVNamespace` DO，`SHARD` 绑自己的命名空间、`BLOBS` 绑可写 disk）。目录必须先存在，否则 workerd 拒绝启动。
- 生成物：`.workerd/`（dev 配置与打包产物）、`data/`（KV 状态）、`dist/` 都在 `.gitignore` 里。

## 5. 部署

- Docker 三阶段：`turbo prune dashboard --docker` 裁剪 workspace → 在**最终目录结构**里 `bun install --frozen-lockfile` → `turbo run build --filter=dashboard`。
- 运行镜像 `gcr.io/distroless/cc-debian12:nonroot`，不装 Node：workerd 的 npm 包只是启动器，取 `@cloudflare/workerd-*/bin/workerd` 原生二进制并 `strip --strip-unneeded`。
- distroless 没有 shell / curl / mkdir：`/app/data`（属主 65532）和 `/tmp` 在构建阶段造好再拷进去；健康检查只能用平台 HTTP 探针。
- 线上（Northflank）：项目 `master`、服务 `vultro`、端口 8787、GitHub `Atticus6/vultro` push 自动构建。**没有挂卷时计数会随容器重建归零**，要持久化就挂 volume 到 `/app/data`。

## 6. 踩过的坑（别再踩）

- `turbo prune` 的 `bun.lock` 在 `out/` 根，`out/full` 里没有 → Dockerfile 必须单独 `COPY` 它，否则 turbo 报 `Lockfile not found`。
- 依赖必须在“最终目录结构”（源码已在位）里安装；从别的 stage 整目录 `COPY node_modules` 会让 `.bin` / workspace 软链失效，表现为 `vite: command not found`。
- 构建镜像里 `bun -e 'import "workerd"'` 解析不到该包 → 直接用 `find node_modules -path '*@cloudflare/workerd-*/bin/workerd'`。
- workerd 的 Linux 二进制动态链接 glibc（`ld-linux-x86-64.so.2`、`libc.so.6`），**Alpine/musl 跑不了**；要小只能走 distroless。
- `workerd serve` 的 disk / assets 路径相对**工作目录**（不是配置文件目录），embed 相对配置文件；两者别混。
- `bun test` 在没有测试文件时会失败，dashboard 的脚本用 `bun test --pass-with-no-tests`。

## 7. 验收

改完至少跑：

```bash
bun run test          # format + typecheck + test 全绿
cd apps/dashboard && bun run build && bun run preview   # 手测 / 与 /api/counter
```

涉及容器改动时，本地按 Dockerfile 的阶段顺序模拟一遍（prune → 安装 → 构建 → 只用 `dist/` 起 workerd），再推给 Northflank 验证。
