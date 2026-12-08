import { defineConfig } from "vite";
import { vultro } from "@vultro/vite-plugin";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * Vite config for the Cloudflare runtime app (frameworkEntry + TanStack Start).
 *
 * The plugin order follows the official TanStack Start Cloudflare guide:
 * `cloudflare()` first with the ssr environment declared, then
 * `tanstackStart()`, then `react()`. `vultro()` uses enforce: "pre" and comes
 * first so codegen always runs before everything else.
 *
 * Port 8791 belongs to this app alone so it never clashes with
 * Cloudflare(8787) / Bun(8788) / Node(8789) / Cloud(8790).
 */
export default defineConfig({
  plugins: [
    vultro(),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart(),
    react(),
    tailwindcss(),
  ],
  server: {
    port: 8791,
    // CORS is handled solely by @vultro/core (Hono cors) inside the runtime, so
    // dev and production share the same headers; Vite's own CORS is disabled
    // here so the two rule sets cannot override each other.
    cors: false,
  },
});
