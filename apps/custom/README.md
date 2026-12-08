# custom

A custom `Bun.serve` example: it reuses the same `convex/` business code and React UI from `@vultro/play-shared`, but skips the Vite plugin and composes `createBunRuntime` + `createBunHandler` from `@vultro/runtime-bun` directly.

How it differs from `plays/play-bun`:

- `plays/play-bun`: Vite frontend + Bun child process (the same developer experience as the two other runtimes);
- `apps/custom`: Bun's native HTML bundler + `Bun.serve`, showing a fully custom server orchestration.

## Running

```bash
cd apps/custom
bun index.ts
```

Listens on `http://0.0.0.0:3000` by default and writes data to `.vultro/data.sqlite`.

The frontend needs no prior build: `index.html` is handed to Bun's built-in bundler via `import index from "./index.html"`, which compiles the TSX it references on demand. The entry is `src/client.tsx`, which reuses the React components of `@vultro/play-shared/src/App`.

### Tailwind

Bun's built-in bundler does not compile Tailwind v4; this app compiles `src/styles.css` inside the `Bun.serve` static asset pipeline through `bun-plugin-tailwind`. `bunfig.toml` already configures it:

```toml
[serve.static]
plugins = ["bun-plugin-tailwind"]
```

Environment variables:

| Variable                | Default                  | Purpose                                     |
| ----------------------- | ------------------------ | ------------------------------------------- |
| `PORT`                  | `3000`                   | Listening port                              |
| `HOST`                  | `0.0.0.0`                | Listening address                           |
| `VULTRO_DATA_DIR`       | `apps/custom/.vultro`    | SQLite data directory                       |
| `VULTRO_DEPLOYMENT_URL` | `http://localhost:$PORT` | Public URL used to build file URLs          |
| `VULTRO_ADMIN_TOKEN`    | unset                    | Admin token for system UDFs / the dashboard |

## Verifying

Once the server is up, run the end-to-end checks with the official Convex client:

```bash
cd apps/custom
VULTRO_BUN_URL=http://localhost:3000 bun ../../plays/play-shared/scripts/e2e-bun.ts
```

Covers HTTP mutation / query, WebSocket live subscriptions and error shapes.

## Data

`.vultro/` is the local runtime directory and is already in `.gitignore`. The SQLite file can be inspected with `sqlite3 .vultro/data.sqlite`; deleting the directory wipes the data.
