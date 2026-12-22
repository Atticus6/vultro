# Vultro

[简体中文](README.zh-CN.md)

Vultro is a **self-hosted, Convex-compatible backend**. Use the Convex SDK to define schemas and functions, and build reactive apps that update when your data changes.

## Why Vultro?

- **Realtime with the Convex SDK.** Write queries, mutations, actions, and HTTP actions, and subscribe to live data with `ConvexReactClient`.
- **Run it where your app runs.** Use Bun or Node.js with local SQLite and file storage, or Cloudflare Workers with Durable Object SQLite and R2. Embed the backend in a Nitro app or run it as a standalone service.
- **Inspect and test locally.** Browse data and run functions in the self-hosted Dashboard, inspect live traffic with the in-page DevTools, or test functions against an isolated in-memory backend.

## Quick start

The commands below use Bun as the package manager. Choose `--runtime node`, `--runtime bun`, or `--runtime cloudflare` to tell Vultro where the backend will run. Node.js and Cloudflare Workers deployments do not require Bun on the host.

### Create a new project with `vultro create`

```bash
bunx vultro create my-app --runtime node --package-manager bun --install
cd my-app
bun run dev
```

Open the URL printed by Vite (usually <http://localhost:3000>). The CLI creates a chat app with realtime text and image messages and a backend mounted at `/convex`.

### Add Vultro to an existing project with `vultro init`

From the project's root:

```bash
bunx vultro init --runtime node
```

If the project already uses Nitro, keep running its usual dev command. Otherwise, start the standalone backend with `bun run dev:vultro` and point your frontend's Convex client at `http://127.0.0.1:3100`. If the project lacks a `convex/` directory, `init` adds starter functions.

> These commands require access to the CLI and its dependencies in your package registry.
