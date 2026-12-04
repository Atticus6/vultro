---
title: 构建与部署
description: Vite 构建产物、Bun 启动方式、反向代理、数据备份与进程管理。
---

## 构建

```bash
cd plays/play-bun
bun run build
```

产物：

```text
dist/client/          前端静态资源
dist/server/index.js  Bun 服务端（API + 静态托管）
dist/server/assets/   QuickJS 懒加载 chunk 与 wasm
```

## 启动

```bash
bun dist/server/index.js
```

服务端会：

- 打开或创建 `dataDir/data.sqlite`；
- 提供 `/api/*`、`/_storage/*`、`/health`；
- 处理 `/api/<version>/sync` WebSocket；
- 托管 `dist/client` 静态资源，并把未知路径回退到 `index.html`。

## 配置

```ts
// vultro.config.ts
export default defineConfig({
  runtime: "bun",
  prefix: "/v1",
  bun: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: "/var/lib/vultro",
  },
});
```

生产环境建议把 `dataDir` 指到持久化磁盘，而不是项目目录。

## 反向代理

推荐由 Caddy / Nginx 终止 TLS，再转发到 Bun：

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
}
```

WebSocket 必须保留 `Upgrade` / `Connection` 头，否则实时订阅会失败。

## 进程管理

- 用 systemd、supervisord 或容器编排托管；
- 只启动一个写进程；不要多个进程共享同一个 SQLite 文件；
- 进程重启后，pending 的计划任务会按 `runAt` 重新安排；
- 先优雅关闭再替换二进制，避免读到半写入的 SQLite。

## 数据备份

备份整个 `dataDir`：

```bash
sqlite3 /var/lib/vultro/data.sqlite ".backup '/backup/data.sqlite'"
cp -a /var/lib/vultro/blobs /backup/blobs
```

或者使用 DeploymentSnapshot 导出运行时无关 JSON，便于迁移到其他运行时。

## 环境变量

| 变量                                          | 用途                               |
| --------------------------------------------- | ---------------------------------- |
| `VULTRO_ADMIN_TOKEN`                          | 系统接口 admin token               |
| `VULTRO_AUTH_JWKS_URI` / `VULTRO_AUTH_DOMAIN` | 用户 JWT 验签                      |
| `VULTRO_AUTH_ISSUER` / `VULTRO_AUTH_AUDIENCE` | issuer / audience 校验             |
| `S3_*`                                        | 使用 S3 BlobStore 时由应用自己读取 |

连接串与 token 只从环境变量或 secret 读取，不要提交到仓库。
