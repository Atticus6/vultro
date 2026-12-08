# play-cloudflare

The Cloudflare runtime app built on `@vultro/play-shared`.

- Business functions and React UI: `plays/play-shared`
- Runtime: `@vultro/runtime-cf` (Durable Objects + Worker + R2)
- Dev server: Vite + `@cloudflare/vite-plugin`, via `vultro dev`

```bash
bun run dev                 # http://localhost:8787
bun run test:playwright     # Playwright, uses port 8787 on its own
bun run build               # dist/play (Worker) + dist/client
bun run deploy              # vite build && wrangler deploy
```

Install browsers before running Playwright for the first time:

```bash
bunx playwright install chromium
```

See `plays/play-shared/README.md` for the dashboard / E2E admin notes.
