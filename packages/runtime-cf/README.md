# @vultro/runtime-cf

`@vultro/core` 的 **Cloudflare Workers / Durable Objects 适配层**。

## 职责

把平台无关的内核装配到 Cloudflare 上：

- `createRuntime()`：返回 `VultroDO` / `VultroSyncDO` / Worker 三件套；
- `defineWorker()`：更高层的组合入口（一次返回 DO + RPC entrypoint + Worker）；
- `defineConfig()`（`@vultro/runtime-cf/config`）：恒等函数，仅提供 `VultroConfig`
  类型；真正的默认值 / 运行时预设 / 路径归一化由 `resolveVultroConfig()`
  完成（参考 Nitro 的 `defineConfig` + `loadOptions` 设计）；Cloudflare 分支
  注入绑定并生成不依赖 `src/index.ts` 模板的 Worker 入口；
- `createRuntimeWorker()`：Worker 路由（HTTP API 转发、WebSocket 按 shard 转发）；
- `createSyncCoordinatorDO()`：`global-auto` 拓扑的 shard 协调器；
- `isolated.ts`：isolated UDF 执行（UDF 跑在独立 Worker，经 RPC 访问数据服务）。

## 为什么不放在 core

`packages/core` 不允许出现任何 `cloudflare:*` 导入或 Durable Object 专属类型，
这样 Bun 运行时才能复用同一份内核。Cloudflare 的 `WebSocketPair`、DO alarm、
`DurableObjectNamespace` 等只在本包里出现。

## 同步逻辑在哪

**不在这里。** 订阅 / 广播 / 认证协议全部在 `@vultro/core` 的 `SyncEngine` 里，
本包的 `VultroSyncDO` 只是把 `WebSocketPair` 握手和 DO alarm 接到引擎上。
这样 CF 与 Bun 的协议行为天然一致。
