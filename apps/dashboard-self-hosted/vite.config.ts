import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vite config for the Vultro self-hosted dashboard.
 *
 * This app is a pure frontend SPA: it connects to any deployed Vultro / Convex-compatible
 * backend over HTTP + WebSocket and needs no Worker or database of its own. So the config only
 * does three things:
 *
 * 1. `tanstackRouter` scans `src/routes/**` and generates `src/routeTree.gen.ts`;
 * 2. `react()` handles JSX / Fast Refresh;
 * 3. `tailwindcss()` compiles `@vultro/ui`'s shadcn theme and Tailwind v4 utilities.
 *
 * The router plugin must come before `react()`, otherwise the generated route tree lacks the
 * transform results React components need.
 */
export default defineConfig({
  resolve: {
    // `@/` is the app-internal source alias (tsconfig paths only affect type checking; Vite's
    // dev resolver does not read them). Configuring it explicitly keeps dev and build on the same paths.
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [
    tanstackRouter({
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      // Generated files are maintained by the plugin; no user confirmation needed.
      autoCodeSplitting: true,
    }),
    react(),
    tailwindcss(),
  ],
  server: {
    // Close to the official self-hosted dashboard's port 6790 so it does not clash with play (8787);
    // override with `bun run dev -- --port 6793`.
    port: 6790,
  },
});
