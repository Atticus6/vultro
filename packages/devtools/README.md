# @vultro/devtools

[简体中文](README.zh-CN.md)

An in-page overlay for inspecting live traffic from the Convex client. It observes the browser's WebSockets before the client connects and renders the activity, subscriptions, performance statistics, and logs in a shadow root.

## Enable the overlay

[The Nitro module](../nitro/README.md) already injects the hosted overlay during development. For a frontend-only Vite app, use the standalone plugin. If using it alongside the Nitro module, disable Nitro's injection with `vultroNitro({ devtools: false })` (keep any other options such as `prefix`).

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { vultroDevTools } from "@vultro/devtools/vite";

export default defineConfig({
  plugins: [vultroDevTools({ position: "bottom-right", locale: "en" })],
});
```

The plugin injects the entry only for Vite `serve` in `development` mode. `enabled: false` disables injection. `position` supports `bottom-right` (default), `bottom-left`, `top-right`, and `top-left`. `locale` supports `en` and `zh`; a saved preference takes precedence, and the default follows the browser.

## Inspect a session

- **Activity:** query, mutation, action, and connection events with arguments, results, errors, and timings. Live-query pushes appear as updates.
- **Subscriptions:** active subscriptions with arguments, current values, update counts, and byte sizes.
- **Performance and Logs:** latency percentiles, slow calls, per-function metrics, and captured log lines linked to their calls.
- **Settings:** recording controls, log capture, history size, simulated latency and jitter, session import/export, and language selection.

Open the panel with the floating button or **Ctrl/Cmd+Shift+D**. Drag the button or panel header to reposition it; **Ctrl/Cmd+K** focuses search, and **Esc** closes details or the panel. Activity and logs stay in memory for the current page (1,000 rows by default). Export a session to keep a copy.

## Manual integration

Call `initDevTools` before the Convex client opens a WebSocket:

```ts
if (import.meta.env.DEV) {
  const { initDevTools } = await import("@vultro/devtools/client");
  initDevTools({ position: "bottom-right" });
}
```

The client also exports `DevToolsStore`, `decodeClientFrame`, `decodeServerFrame`, and `observeWebSockets` for custom tooling. The [Dashboard build](../../apps/dashboard-self-hosted/README.md) bundles this entry into a standalone `devtools.js` script.

Run `bun run --filter @vultro/devtools test` from the repository root.
