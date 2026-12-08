# @vultro/runtime-cf

The **Cloudflare Workers / Durable Objects adapter layer** for `@vultro/core`.

## Responsibilities

Wires the platform-agnostic kernel onto Cloudflare:

- `createRuntime()`: returns the `VultroDO` / `VultroSyncDO` / Worker trio;
- `defineWorker()`: the higher-level composition entry (returns DOs + RPC entrypoints +
  Worker in one call);
- `defineConfig()` (`@vultro/runtime-cf/config`): an identity function that only provides
  the `VultroConfig` type; the real defaults / runtime presets / path normalization are
  done by `resolveVultroConfig()` (following Nitro's `defineConfig` +
  `loadOptions` design); the Cloudflare branch injects bindings and generates a Worker
  entry that does not depend on the `src/index.ts` template;
- `createRuntimeWorker()`: Worker routing (forwards the HTTP API, forwards WebSocket by shard);
- `createSyncCoordinatorDO()`: the shard coordinator for the `global-auto` topology;
- `isolated.ts`: isolated UDF execution (UDFs run in a separate Worker and reach the data
  service over RPC).

## Why it is not in core

`packages/core` may not contain any `cloudflare:*` import or Durable Object-specific
type, so the Bun runtime can reuse the same kernel. Cloudflare's `WebSocketPair`, DO
alarms, `DurableObjectNamespace` and friends only appear in this package.

## Where the sync logic lives

**Not here.** The subscription / broadcast / auth protocol all lives in
`@vultro/core`'s `SyncEngine`; this package's `VultroSyncDO` only attaches the
`WebSocketPair` handshake and DO alarms to the engine. That keeps the protocol behavior
of CF and Bun identical by construction.
