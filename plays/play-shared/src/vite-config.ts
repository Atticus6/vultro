import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { vultro, vultroDevTools } from "@vultro/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vite config factory shared by every play runtime app.
 *
 * Vite builds two environments at once:
 * - the browser: index.html -> src/main.tsx -> the shared `src/client.tsx`;
 * - the server: a virtual entry injected at compile time by `@vultro/vite-plugin`.
 *
 * The app installs `@cloudflare/vite-plugin`, so a plain `cloudflare()` call is
 * enough; `vultro()` redirects the local persistence directory to `.vultro/state`.
 * When the runtime is not cloudflare, `vultro()` disables the Cloudflare plugin in
 * its `config` hook. Apps only need to call
 * `createPlayViteConfig({ port })` from `vite.config.ts`.
 */

/** Options for `createPlayViteConfig`. */
export interface PlayViteConfigOptions {
  /** Dev server port for this app; each runtime has its own so tests never collide. */
  port: number;
}

/**
 * Vite config shared by every play runtime app.
 *
 * This config only wires up the frontend and the Vultro plugin; the runtime is
 * chosen by each app's `vultro.config.ts`, and the Cloudflare local persistence
 * directory is handled inside `@vultro/vite-plugin`.
 */
export function createPlayViteConfig(options: PlayViteConfigOptions) {
  return defineConfig({
    plugins: [
      // Watches the shared convex/ directory and reruns vultro codegen on change.
      // WASM handling is enabled inside the plugin based on the runtime in
      // `vultro.config.ts`: Bun / Node inline a WebAssembly.Module while
      // Cloudflare keeps native `.wasm` imports.
      vultro(),
      // Development-only overlay showing the app's live queries / mutations with
      // args, results, durations and log lines (bottom-right; Ctrl/Cmd+Shift+D).
      vultroDevTools(),
      react(),
      tailwindcss(),
      // @cloudflare/vite-plugin is installed by the app; vultro() redirects the
      // local persistence directory to .vultro/state in configResolved, so no
      // options are needed here.
      cloudflare(),
    ],
    server: {
      port: options.port,
      // CORS is handled uniformly by @vultro/core (Hono cors) in the runtime, so
      // dev and production share one set of headers; Vite's built-in CORS is off
      // to keep the two rule sets from overriding each other.
      cors: false,
    },
  });
}
