# play-cloud

The Cloud (`workerd`) runtime app built on `@vultro/play-shared`.

- Business functions and React UI: `plays/play-shared`
- Runtime: `@vultro/runtime-cloud` (a slimmed-down `workerd` `.capnp` plus Vite orchestration)
- Dev server: Vite frontend + a local `workerd` process (same port `8790`)

```bash
bun run dev                 # http://localhost:8790 (Vite + local workerd)
bun run test:e2e            # official Convex client E2E
bun run test:playwright     # Playwright, uses port 8790 on its own
bun run build               # dist/client + dist/server/index.js (Cloudflare Worker output)
```
