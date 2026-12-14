# vultro

Convex 兼容、跑在 Cloudflare 上的自托管平台。仓库是 Bun workspaces + Turbo。

## 开发

```bash
bun install
bun run dev          # turbo：dashboard 的 Vite dev（workerd 同端口提供 /_vultro、/api 等）
bun run test         # turbo：typecheck → test
bun run typecheck
bun run format:check
```

## 构建与本地运行产物

```bash
cd apps/dashboard
bun run build        # dist/client（静态资源）+ dist/server（Worker + workerd.capnp）
bun run preview      # workerd serve dist/server/workerd.capnp --experimental
```

## Docker

```bash
docker build -t vultro-dashboard .
docker run --rm -p 8787:8787 vultro-dashboard

# 或
docker compose up --build
```

镜像里用 `turbo prune dashboard --docker` 裁剪 workspace：先只装 dashboard 需要的
依赖（依赖层可缓存），再跑 `turbo run build --filter=dashboard`。运行阶段基于
`gcr.io/distroless/cc-debian12:nonroot` + workerd 原生二进制（**不装 Node**）——
`workerd` 的 npm 包只是启动器，真正跑 Worker 的是平台相关的原生二进制；构建阶段会
`strip --strip-unneeded` 掉它的符号表（Cloudflare 发的是未 strip 版本）。静态资源与
后端接口由 workerd 的 assets 服务在 8787 一个端口上提供。

distroless 里没有 shell、curl、mkdir，所以 `/app/data`（KV 数据）与 `/tmp` 都在构建
阶段建好再拷进去，属主是镜像自带的 `65532` 非 root 用户；健康检查请用平台的 HTTP
探针，容器内没法 `exec` 进去排障，只能看日志。
详见 `apps/dashboard/README.md` 的 Docker 一节。

## 目录

| 路径              | 说明                                                     |
| ----------------- | -------------------------------------------------------- |
| `apps/dashboard`  | 控制台前端（TanStack Router + Vite）与 `backend/` Worker |
| `packages/core`   | Convex 兼容内核                                          |
| `packages/shared` | 跨包共用的纯函数                                         |
| `packages/test`   | 内存版 bun:test 测试工具                                 |
