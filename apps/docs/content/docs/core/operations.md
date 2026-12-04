---
title: 日志与用量
description: 执行日志、/api/usage、usage limits 与官方 dashboard 的 Logs / Usage 页。
---

Vultro 把每次函数执行的日志与统计写入 `_vultro_execution_logs`，按 namespace
保留最近 500 条。DO 重启后，Project Usage、Logs 和 usage limits 的当前用量不会
归零。

## 记录什么

- 函数路径与类型（query / mutation / action）；
- 成功 / 失败、错误信息；
- 耗时；
- 读写文档数；
- 返回字节数；
- `console.*` 产生的结构化 `logLines`。

## 查看方式

- 官方 dashboard 的 **Logs** 页：实时日志流与 usageStats；
- `/api/usage`：调用次数、错误、耗时、读写文档统计；
- `/api/app_metrics/stream_function_logs`：dashboard 使用的日志流；
- `/api/app_metrics/*`：延迟、并发、调度延迟、缓存命中等指标。

```bash
curl -H "Authorization: Convex $VULTRO_ADMIN_TOKEN" \
  http://localhost:8787/api/usage
```

非 localhost 请求需要 admin token。

## Usage limits

系统接口提供：

```text
GET    /list_usage_limits
POST   /create_usage_limit
POST   /update_usage_limit/:id
DELETE /delete_usage_limit/:id
GET    /get_current_usage
```

限额支持按天 / 按月统计，类型为：

- `warning`：只告警；
- `disable`：达到阈值后阻止 mutation / action。

当前用量从执行日志汇总，因此重启不会丢失。官方 dashboard 的 Settings 页可以
管理这些限额。

## 自托管 Dashboard

`apps/dashboard-self-hosted` 通过同一套 API 展示 Health、日志、Schema、文件、
调度、历史与 usage limits。它不新增后端，也不绕过 `_system/frontend/*` 与
`/api/*` 的鉴权。

## 运维建议

- 生产环境设置强随机 `VULTRO_ADMIN_TOKEN`；
- 不要把 admin token 或用户 JWT 写进日志；
- 日志保留条数有限，长期审计应导出到外部系统；
- 限额按 deployment 生效，组件调用也计入统计。
