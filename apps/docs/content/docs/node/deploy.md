---
title: 构建与部署
description: Node 构建产物、启动方式、反向代理与数据备份。
---

## 构建

```bash
cd plays/play-node
bun run build
```

产物：

```text
dist/client/          前端静态资源
dist/server/index.js  Node 服务端（API + 静态托管）
dist/server/assets/   QuickJS 懒加载 chunk 与 wasm
```

## 启动

```bash
node dist/server/index.js
```

需要 Node 22+（`node:sqlite`）。服务端会打开或创建 `dataDir/data.sqlite`，
提供 HTTP API、WebSocket 与 `dist/client` 静态资源。

## 配置

```ts
export default defineConfig({
  runtime: "node",
  prefix: "/v1",
  node: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: "/var/lib/vultro",
  },
});
```

生产环境把 `dataDir` 指到持久化磁盘。

## 反向代理

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 3600s;
}
```

WebSocket 需要 `Upgrade` / `Connection`，长连接建议延长 `proxy_read_timeout`。

## 进程管理

- 用 systemd / Docker / Kubernetes 托管；
- 只运行一个写进程；
- 先停止流量再优雅关闭，避免替换二进制时读到半写入的 SQLite；
- 计划任务在重启后按 `runAt` 重新安排。

## 数据备份

```bash
sqlite3 /var/lib/vultro/data.sqlite ".backup '/backup/data.sqlite'"
cp -a /var/lib/vultro/blobs /backup/blobs
```

跨运行时迁移使用 DeploymentSnapshot，不要直接复制 Cloudflare DO 的 SQLite 文件。

## 环境变量

| 变量                                          | 用途                               |
| --------------------------------------------- | ---------------------------------- |
| `VULTRO_ADMIN_TOKEN`                          | 系统接口 admin token               |
| `VULTRO_AUTH_JWKS_URI` / `VULTRO_AUTH_DOMAIN` | 用户 JWT 验签                      |
| `VULTRO_AUTH_ISSUER` / `VULTRO_AUTH_AUDIENCE` | issuer / audience 校验             |
| `DATABASE_URL`                                | 使用 Postgres / MySQL 时由应用读取 |

token 与连接串只从环境变量或 secret 读取。
