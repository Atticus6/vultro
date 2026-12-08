# play-node

The Node runtime app built on `@vultro/play-shared`.

- Business functions and React UI: `plays/play-shared`
- Runtime: `@vultro/runtime-node` (`node:http` + `node:sqlite` + `ws`)
- Dev server: Vite frontend + Node runtime (in-process middleware on the same port)

```bash
bun run dev                 # http://localhost:8789
bun run test:playwright     # Playwright, uses port 8789 on its own
bun run build               # dist/client + dist/server
bun run start               # node dist/server/index.js
```

Install browsers before running Playwright for the first time:

```bash
bunx playwright install chromium
```
