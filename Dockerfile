# syntax=docker/dockerfile:1

# ============================================================================
# 1. 裁剪 workspace：用 turbo prune 只留下 dashboard 及其 workspace 依赖
#    产物：out/json（裁剪后的 package.json）、out/full（源码）、out/bun.lock
# ============================================================================
FROM oven/bun:1.4.5 AS pruner

WORKDIR /repo
ENV TURBO_TELEMETRY_DISABLED=1

COPY . .
RUN bun install --frozen-lockfile
RUN bunx turbo prune dashboard --docker --out-dir=/tmp/out

# ============================================================================
# 2. 构建：在最终目录结构里装依赖再构建
#    prune 的锁文件在 out/ 根，full/ 不带它，所以要单独拷过来；
#    依赖必须装在完整源码旁边，node_modules/.bin 和 workspace 软链才会正确生成。
# ============================================================================
FROM oven/bun:1.4.5 AS build

WORKDIR /repo
ENV TURBO_TELEMETRY_DISABLED=1

COPY --from=pruner /tmp/out/bun.lock ./bun.lock
COPY --from=pruner /tmp/out/json/ ./
COPY --from=pruner /tmp/out/full/ ./

RUN bun install --frozen-lockfile
RUN bunx turbo run build --filter=dashboard

# workerd 的 npm 包 bin 只是 Node 启动器，真正干活的是平台相关的原生二进制。
# 直接按路径找（不同环境下 bun 解析/提升行为不一致），再 strip 掉符号表：
# Cloudflare 发的是 not stripped 调试版，删符号能省一半左右，功能不变。
RUN set -eu; \
    binary="$(find /repo/node_modules -type f -path '*@cloudflare/workerd-*/bin/workerd' | head -n1)"; \
    if [ -z "$binary" ]; then \
      echo "未找到 workerd 原生二进制，请确认 node_modules 里有 @cloudflare/workerd-*" >&2; \
      exit 1; \
    fi; \
    echo "使用 $binary"; \
    cp "$binary" /workerd; \
    apt-get update; \
    apt-get install -y --no-install-recommends binutils; \
    rm -rf /var/lib/apt/lists/*; \
    before="$(stat -c%s /workerd)"; \
    strip --strip-unneeded /workerd; \
    after="$(stat -c%s /workerd)"; \
    echo "workerd: $((before / 1024 / 1024)) MB -> $((after / 1024 / 1024)) MB (--strip-unneeded)"; \
    ls -lh /workerd

# ============================================================================
# 3. 运行阶段：debian slim + workerd 原生二进制（不装 Node）
#    静态资源与 Worker 由 workerd 的 assets 服务在同一个端口提供。
# ============================================================================
FROM debian:bookworm-slim AS runtime

# workerd 只依赖 glibc（libm/libdl/librt/libpthread/libc）；
# ca-certificates 供出站 HTTPS，curl 供健康检查。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /app app

COPY --from=build --chmod=755 /workerd /usr/local/bin/workerd

WORKDIR /app
COPY --from=build --chown=10001:10001 /repo/apps/dashboard/dist ./dist

# KV 数据目录：workerd 要求 disk 目录已存在；挂卷到 /app/data 才能跨重启保留。
RUN mkdir -p /app/data/kv /app/data/blobs && chown -R 10001:10001 /app/data

ENV NODE_ENV=production
# 不用 root 跑：workerd 只读 dist，不需要额外权限。
USER 10001:10001

EXPOSE 8787

# capnp 里的 socket 是 127.0.0.1:8787，容器内覆盖成 *:8787 才能从宿主机访问。
CMD ["workerd", "serve", "dist/server/workerd.capnp", "--experimental", "--socket-addr", "http=*:8787"]
