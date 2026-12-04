---
title: Dashboard
description: 官方 embedded dashboard 与自托管 dashboard 的连接方式、鉴权与可用页面。
---

Vultro 不自带 dashboard 页面，提供两种连接方式。

## 官方 embedded dashboard

<https://dashboard-embedded.convex.dev/>

登录时填 deployment URL 与 admin key：

```text
Deployment URL: http://localhost:8787
Admin key:      <VULTRO_ADMIN_TOKEN，或本地任意值>
```

兼容层实现了 Data / Functions / Schema / Files / Schedules / History / Logs
页需要的 `_system/frontend/*` 系统 UDF，以及：

- `/api/shapes2`、`/api/json_schemas`；
- `/api/app_metrics/*`（日志流、延迟、并发、调度延迟）；
- `/api/usage`、`/api/check_admin_key`；
- usage limits 相关设置接口。

组件数据可以按 `componentId` 浏览和编辑。

## 自托管 dashboard

`apps/dashboard-self-hosted` 是一个纯 SPA，通过 HTTP + WebSocket 连接任意
deployment：

```bash
cd apps/dashboard-self-hosted
bun run dev
```

打开 <http://localhost:6790>，填写：

```text
Deployment URL: http://localhost:8787/v1
Admin key:      <VULTRO_ADMIN_TOKEN>
```

它可以查看：

- Health 指标图表；
- 表数据浏览 / 筛选 / 编辑；
- 运行 query / mutation / action；
- Schema 图形与文件；
- 执行日志、写入历史；
- 调度任务与 usage limits。

它不新增后端，也不绕过系统接口的鉴权。

## 鉴权

系统 UDF 与系统接口默认只对 localhost 开放。非 localhost 请求必须：

```bash
VULTRO_ADMIN_TOKEN=<strong-random-token>
```

```http
Authorization: Convex <token>
```

本地开发：

- Cloudflare dev 由 Vite 插件注入信任 localhost 的变量；
- Bun / Node dev 通过 Unix socket 连接，来源被视为本机；
- 因此本地不需要设置 admin token。

## 安全建议

- 生产环境使用强随机 token；
- 不要把 token 写进代码、wrangler vars 或提交记录；
- dashboard 的写操作会走真实事务和 schema 校验；
- token 不会写入日志或长期持久化存储。

## 常见问题

| 现象         | 检查                                           |
| ------------ | ---------------------------------------------- |
| 连接 401     | admin token 是否正确、是否带 `Convex` 前缀     |
| 页面空白     | deployment URL 是否带了正确 prefix（如 `/v1`） |
| 日志不更新   | WebSocket 是否被代理拦截                       |
| 表格写不进去 | schema 是否接受该字段、是否达到 usage limit    |
