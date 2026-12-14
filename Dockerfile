# syntax=docker/dockerfile:1

# ============================================================================
# 1. 裁剪 workspace：用 turbo prune 只留下 dashboard 及其 workspace 依赖
#    产物是 out/json（裁剪后的 package.json + bun.lock）与 out/full（源码）
# ============================================================================
FROM oven/bun:1.4.5 AS pruner

WORKDIR /repo
ENV TURBO_TELEMETRY_DISABLED=1

COPY . .
RUN bun install --frozen-lockfile
RUN bunx turbo prune dashboard --docker --out-dir=/tmp/out

# ============================================================================
# 2. 只安装裁剪后的依赖：源码变化时这一层仍可命中缓存
# ============================================================================
FROM oven/bun:1.4.5 AS deps

WORKDIR /repo
COPY --from=pruner /tmp/out/json/ ./
RUN bun install --frozen-lockfile

# ============================================================================
# 3. 构建：补上源码，只跑 dashboard（client + server 两个构建阶段）
# ============================================================================
FROM oven/bun:1.4.5 AS build

WORKDIR /repo
ENV TURBO_TELEMETRY_DISABLED=1

COPY --from=deps /repo/node_modules ./node_modules
COPY --from=pruner /tmp/out/full/ ./
RUN bunx turbo run build --filter=dashboard

# workerd 的 npm 包 bin 只是 Node 启动器，真正干活的是平台相关的原生二进制，
# 这里取当前架构的那份，运行阶段就不用装 Node。
RUN cp "$(bun -e 'import w from "workerd"; console.log(typeof w === "string" ? w : w.default)')" /workerd

# ============================================================================
# 4. 运行阶段：debian slim + workerd 原生二进制（不装 Node）
#    静态资源与 Worker 由 workerd 的 assets 服务在同一个端口提供。
# ============================================================================
FROM debian:bookworm-slim AS runtime

# workerd 只依赖 glibc；ca-certificates 供出站 HTTPS，curl 供健康检查。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /app app

COPY --from=build --chmod=755 /workerd /usr/local/bin/workerd

WORKDIR /app
COPY --from=build --chown=10001:10001 /repo/apps/dashboard/dist ./dist

ENV NODE_ENV=production
# 不用 root 跑：workerd 只读 dist，不需要额外权限。
USER 10001:10001

EXPOSE 8787

# capnp 里的 socket 是 127.0.0.1:8787，容器内覆盖成 *:8787 才能从宿主机访问。
CMD ["workerd", "serve", "dist/server/workerd.capnp", "--experimental", "--socket-addr", "http=*:8787"]
