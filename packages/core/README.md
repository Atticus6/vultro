# @vultro/core

[简体中文](README.zh-CN.md)

Convex-compatible backend engine. It runs registered functions, stores documents in SQLite, and exposes the HTTP and WebSocket sync protocols. Most projects use it through the [CLI](../cli/README.md), [Nitro module](../nitro/README.md), or [test harness](../test/README.md).

## Integration

A custom host provides a `SqlDatabase` adapter for SQLite and a `KeyValueStore` for storage data. It also adapts each WebSocket connection to the `SyncSocket` interface (`send` and `close`). The host wires the returned HTTP handler and sync engine into its own server lifecycle.

```ts
import { createHttpHandler, Engine, SyncEngine } from "@vultro/core";

const engine = await Engine.create({ database, kv, schema, modules });
const http = createHttpHandler(engine);
const sync = new SyncEngine({ engine });
```

Here `schema` is your Convex schema, `modules` is the function-module registry, and `database` and `kv` are host adapters. HTTP routes include `/api/*`, `/_http/*`, `/_storage/*`, and `/health`; sync is at `/api/:version/sync`. The configured prefix applies to both transports. For optional Convex Auth integration, see the [Demo configuration](../../plays/demo/README.md).

| Export                  | Purpose                                                               |
| ----------------------- | --------------------------------------------------------------------- |
| `@vultro/core`          | Engine, platform adapters, schema and function helpers, HTTP and sync |
| `@vultro/core/config`   | Build-time configuration and dependency/version detection             |
| `@vultro/core/server`   | Server-side function and schema helpers                               |
| `@vultro/core/protocol` | Sync protocol types and frames                                        |

## Persistence

Mutations are serialized within an engine and can read their own pending writes. The store commits document writes and the version together on transactional SQLite adapters. After a successful commit, WebSocket sync re-evaluates subscriptions affected by the changed data. Use one running instance per local SQLite file.

Run `bun run --filter @vultro/core test` from the repository root.
