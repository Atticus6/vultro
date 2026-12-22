# Vultro / Convex Demo

[简体中文](README.zh-CN.md)

A runnable Todo app with examples for Convex Workflow, cron jobs, Auth, and HTTP actions. The backend source is in `convex/`, configured in `convex.json`.

## Run locally

With workspace dependencies installed, run from the repository root:

```bash
cd plays/demo
bun run dev
```

Open <http://localhost:4000>. Nitro runs the backend at `http://localhost:4000/convex`, on the same origin as the React frontend. Run `bun run dev:components` instead to expose only the backend at `http://127.0.0.1:3100`.

| Example     | Entry                                                                            | What it demonstrates                                                                        |
| ----------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Todo        | `todos:list`, `todos:add`, `todos:toggle`, `todos:remove`                        | Document reads and writes with realtime UI updates                                          |
| Workflow    | `workflow:start`, `workflow:status`, `workflow:list`                             | The official component runs query and mutation steps to summarize todos                     |
| Cron        | `convex/crons.ts`, `workflow:startScheduled`                                     | Start the same workflow at the start of each UTC hour; call the wrapper directly to test it |
| Auth        | `auth:signUpWithUsernamePassword`, `auth:signInWithUsernamePassword`, `users:me` | Username/password sign-in and authenticated queries                                         |
| HTTP action | `GET /convex/_http/demo/workflows` in the Vite demo                              | Read the most recent workflow summaries over HTTP                                           |

To enable sign-in on Vultro, set `CONVEX_CLOUD_URL` to the public backend URL, including `/convex` if mounted there, and provide a P-256 PKCS#8 private key through `VULTRO_AUTH_PRIVATE_KEY`. For standalone local development, `CONVEX_CLOUD_URL` is `http://127.0.0.1:3100`. Sign-up and sign-in take `username` and `password`. Pass the access token to the client's `setAuth` or use `ConvexAuthProvider`, then call `users:me`.

## Tests

Run from `plays/demo`:

```bash
bun run test
bunx playwright install chromium
bun run test:playwright
# Run only one runtime:
bun run test:playwright --project=node
```

Bun tests use the isolated [`@vultro/test`](../../packages/test/README.md) backend. Playwright starts real Bun, Node.js, and local Cloudflare Worker backends (via Miniflare) to verify realtime updates between browser sessions and reading Workflow results through an HTTP action.

## Compare against Convex

Run `CONVEX_AGENT_MODE=anonymous bun run dev:convex` from `plays/demo` to start the official local backend, or omit `CONVEX_AGENT_MODE` to use the project's configured deployment. In another terminal in the same directory:

```bash
bunx convex run todos:add '{"text":"Try Convex Workflow"}'
bunx convex run workflow:start '{}'
bunx convex run workflow:list '{}'
```

On the official backend, reach the HTTP action through `<VITE_CONVEX_SITE_URL>/demo/workflows`. Run `bun run codegen` when switching back to Vultro if the official Convex CLI regenerated `convex/_generated/`. If `.env.local` still points the frontend to the official deployment, run `VITE_CONVEX_URL=/convex bun run dev` to use Vultro.
