# @vultro/devtools

In-app **DevTools overlay** for Vultro (and Convex-compatible) backends: a floating panel
that shows the app's live backend traffic while you develop.

```ts
// vite.config.ts
import { vultroDevTools } from "@vultro/devtools/vite";

export default defineConfig({
  plugins: [vultroDevTools()],
});
```

> Most projects do not install this package directly: `vultro()` from
> `@vultro/vite-plugin` already includes the overlay in development
> (`vultro({ devtools: { position } })`). Install it on its own when the frontend is not
> built by that plugin, for example a frontend-only app whose backend is a separate
> process.

## What it shows

The overlay patches `window.WebSocket` before the app boots, decodes the sync protocol
(`ModifyQuerySet`, `Mutation`, `Action`, `Transition`, `MutationResponse`, `Connect`, ...)
and renders it in a shadow root:

- **Activity** — queries, mutations, actions and connection frames with args, results,
  errors, duration and the log lines of each call. Live-query pushes are rows too, marked
  `update` and timed since the previous result, so "why did this re-render?" is visible.
  Filter by type / errors and search path / args / result / error / logs.
- **Subscriptions** — the live queries the client currently holds, behind ALL / ACTIVE /
  ERRORS filters, with query id, update count, time since the last result and an
  expandable ARGS / CURRENT VALUE pane with byte sizes.
- **Performance** — totals with percentages, a per-kind latency table (AVG / P50 / P90 /
  P95 / P99), a per-function table (calls, average, p95, errors) and the ten slowest
  operations, ranked.
- **Logs** — every captured line with its level, filterable by All / Log / Info / Warn /
  Error, plus "Copy all" and an auto-scroll switch; each line links back to its call.
- **Settings** — recording state, persistence, log capture, auto-pause on error, history
  cap, simulated latency / jitter for this page's WebSocket, session export / import /
  clear, the shortcut list and the panel-position reset.

Toggle with **Ctrl/Cmd + Shift + D** or the floating button. Drag the floating button or
the panel header to move the overlay anywhere; the position is remembered and
**Settings → Reset position** restores the corner. **Ctrl/Cmd + K** focuses the search, the
arrow keys walk the rows, **Esc** closes the details (then the panel). History is kept in
`localStorage` (1000 rows by default), so a reload does not start from zero.

## Without the Vite plugin

```ts
import { initDevTools } from "@vultro/devtools/client";

if (import.meta.env.DEV) {
  initDevTools({ position: "bottom-right" });
}
```

`@vultro/devtools/client` exports the parts the panel is built from as well —
`DevToolsStore`, `decodeClientFrame`, `decodeServerFrame`, `observeWebSockets`,
`clampAnchor` — so a custom integration can reuse the protocol decoding without the UI.
A dynamic import (as above) keeps the overlay out of production bundles.

## Options

```ts
vultroDevTools({
  enabled: true, // default; only consulted in development
  position: "bottom-right", // "bottom-left" | "top-right" | "top-left"
});
```

The Vite plugin only applies to `serve` in `development` mode: `vite build`,
`vite preview` and custom modes such as `staging` never inject it, so a production
bundle contains zero DevTools bytes. Delivery is pure frontend — the plugin prepends one
`<script type="module" src="/@fs/.../auto.ts">` tag and Vite compiles that TypeScript
module like application code (no extra HTTP endpoint, no second transpiler).

## Relation to Concave DevTools

The overlay speaks the same Convex sync protocol, so it works against Convex Cloud,
Concave and Vultro alike. Concave's published overlay can be loaded at the same time for
comparison; both answer `Ctrl/Cmd+Shift+D`, and both wrap `window.WebSocket`, so pick one
when you are debugging seriously.
