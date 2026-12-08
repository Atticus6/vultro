# `@vultro/runtime-cloud`

A minimal Cloud runtime built on [`cloudflare/workerd`](https://github.com/cloudflare/workerd).

It is effectively an **extremely lean replacement for `@cloudflare/vite-plugin`**: it
does not depend on Wrangler or Miniflare and does not pull in `esbuild`; it bundles the
Worker directly with Vite (including separating native `.wasm`), generates the minimal
`workerd.capnp`, and lets the Vite dev server or a production script launch `workerd` to
run `VultroDO` / `VultroSyncDO`.

## Export layout

- `@vultro/runtime-cloud`: `bundleCloudWorker`, `renderWorkerdCapnp`, `startWorkerd`, `resolveWorkerdBinary`
- `@vultro/runtime-cloud/worker`: `createRuntime`, `createRuntimeWorker`, `defineWorker` (runs inside the `workerd` sandbox)
- `@vultro/runtime-cloud/capnp`: pure Cap'n Proto config rendering

## Using a custom `workerd` binary

Set the environment variable `VULTRO_WORKERD_BIN=/path/to/workerd` or `cloud.workerdBin`
in `vultro.config.ts` to switch to your own patched `workerd` branch.
