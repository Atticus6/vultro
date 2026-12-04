# `@vultro/runtime-cloud`

基于 [`cloudflare/workerd`](https://github.com/cloudflare/workerd) 的极简 Cloud 运行时。

定位上相当于一个 **极度精简的 `@cloudflare/vite-plugin` 替代品**：不依赖 Wrangler 或 Miniflare，也不引入 `esbuild`，直接复用 Vite 打包 Worker（含原生 `.wasm` 分离）、生成最小 `workerd.capnp`，并由 Vite dev server 或生产脚本拉起 `workerd` 执行 `VultroDO` / `VultroSyncDO`。

## 导出结构

- `@vultro/runtime-cloud`：`bundleCloudWorker`、`renderWorkerdCapnp`、`startWorkerd`、`resolveWorkerdBinary`
- `@vultro/runtime-cloud/worker`：`createRuntime`、`createRuntimeWorker`、`defineWorker`（运行在 `workerd` 沙箱内）
- `@vultro/runtime-cloud/capnp`：纯 Cap'n Proto 配置渲染

## 使用自定义 `workerd` 二进制

通过环境变量 `VULTRO_WORKERD_BIN=/path/to/workerd` 或在 `vultro.config.ts` 中设置 `cloud.workerdBin` 即可切换到你二次开发的 `workerd` 分支。
