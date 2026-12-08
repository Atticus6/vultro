# play-bun

The Bun runtime app built on `@vultro/play-shared`.

- Business functions and React UI: `plays/play-shared`
- Runtime: `@vultro/runtime-bun` (`Bun.serve` + `Bun.SQL`)
- Dev server: Vite frontend + Bun runtime (in-process middleware on the same port)

```bash
bun run dev                 # http://localhost:8788
bun run test:playwright     # Playwright, uses port 8788 on its own
bun run build               # dist/client + dist/server
bun run start               # run the built Bun server
```

Install browsers before running Playwright for the first time:

```bash
bunx playwright install chromium
```
