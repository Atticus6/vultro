# play-custom-cloudflare

The Cloudflare runtime app built on `@vultro/play-shared`, demonstrating the **`cloudflare.frameworkEntry` composition mode**: a custom entry (TanStack Start) and the Vultro runtime coexist in one Worker.

- Business functions and React UI: `plays/play-shared`
- Runtime: `@vultro/runtime-cf` (Durable Objects + Worker + R2)
- Custom entry: `src/server.ts` — **one file is the entry of both frameworks**:
  - TanStack Start auto-detects it as its custom server entry
    (`@tanstack/react-start/server-entry`);
  - Vultro's `cloudflare.frameworkEntry` points at it, and the generated Worker
    entry leaves requests under `prefix` (`/v1`) to the Vultro runtime (Convex
    API / sync / system endpoints) while forwarding everything else to it
    (TanStack Start SSR pages and routes).
- **`prefix` is required**: the framework uses it to draw the routing boundary, and config resolution fails without it.
- Static assets are assets-first (the plugin forces `not_found_handling: "none"`
  in frameworkEntry mode): static hits are served by Cloudflare Assets directly,
  misses reach the Worker, and TanStack's handler receives the full
  `(request, env, ctx)`.

```bash
bun run dev                 # http://localhost:8791
bun run test:playwright     # Playwright, uses port 8791 on its own
bun run build               # dist/server (Worker, with TanStack SSR) + dist/client
bun run deploy              # vite build && wrangler deploy
```

Install browsers before running Playwright for the first time:

```bash
bunx playwright install chromium
```

See `plays/play-shared/README.md` for the dashboard / E2E admin notes.
