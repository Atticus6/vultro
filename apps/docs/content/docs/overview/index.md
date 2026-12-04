---
title: 总览
description: Vultro 是什么、为什么要把内核和平台拆开，以及三分钟跑起来的最短路径。
---

Vultro 是一个 **Convex 兼容后端运行时**。它让用户的 `convex/` 代码继续使用官方的
`convex/server`、`convex/values`、`convex/_generated/*` 与 `convex/react`，同时把
事务、查询、实时订阅和 Dashboard 兼容层抽成与平台无关的内核。

换句话说：**业务代码不用改，部署目标可以换。**

## 解决什么问题

Convex 的开发体验很好，但默认与它的托管服务绑定。Vultro 关注的是另一类场景：

- 想在 **Cloudflare Durable Objects** 上运行，利用单实例串行事务与边缘部署；
- 想在自己控制的 **Bun / Node** 进程里运行，数据放在本地 SQLite；
- 想保留 Convex 客户端、Dashboard 与组件生态，而不是重写一套 API。

同一份 `convex/` 代码在三个运行时上共享同一套事务、索引、schema 校验、
同步协议与 HTTP API。平台差异只存在于最外层的适配代码里。

## 三个运行时

| 运行时     | 平台外壳                 | 文档存储                            | 实时连接                  |
| ---------- | ------------------------ | ----------------------------------- | ------------------------- |
| Cloudflare | Worker + Durable Objects | DO SQLite / D1 / Hyperdrive / MySQL | `WebSocketPair` + Sync DO |
| Bun        | `Bun.serve`              | `Bun.SQL` + SQLite 文件             | `server.upgrade`          |
| Node       | `node:http` + `ws`       | `node:sqlite`                       | `ws` WebSocketServer      |

三条路径最终都调用 `packages/core` 的同一套代码。Cloudflare 版把写入串行化交给
单个 Durable Object；Bun / Node 版用进程内 Mutex，单进程天然等价于一个 shard。

## 最短路径

```bash
bun install

# 任选一个示例应用
cd plays/play-bun
bun run dev
```

打开 <http://localhost:8788>，会看到一个使用 `convex/react` 实时订阅 `todos`
表的 Todo List。Cloudflare 与 Node 示例分别在 8787 / 8789 端口，业务代码完全一致。

## 文档地图

- **总览**：架构、兼容边界；
- **核心运行时**：函数、事务、schema、查询、实时订阅、HTTP、文件、调度、鉴权、
  组件、快照与运维；
- **Cloudflare / Bun / Node**：各平台的配置、存储与部署方式；
- **工具与迁移**：CLI、codegen、Vite 插件、测试、自托管 Dashboard 与跨运行时迁移。

## 不做什么

Vultro 不是 Convex 托管服务的复刻，也不依赖任何 `@concavejs/*` 包。它只实现
Convex 公开 API 中自托管场景需要的那部分，并对明确不支持的能力写出限制，而不是
静默返回一个看似成功的空结果。
