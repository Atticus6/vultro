import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as vite from "vite";
import type { Plugin } from "vite";

/**
 * `vultroDevTools()`: the in-app DevTools overlay, development only.
 *
 * The overlay itself lives in `devtools/client.ts` as a self-contained module with
 * no runtime imports: it patches `window.WebSocket` before the app boots, decodes
 * the sync protocol and renders the traffic in a shadow root. This plugin is only
 * the delivery mechanism:
 *
 * 1. `transformIndexHtml` prepends one module script to the page;
 * 2. `configureServer` serves that module, transpiled on the fly.
 *
 * It is intentionally a separate plugin from `vultro()` (like
 * `@concavejs/devtools/vite`): projects that do not want an overlay in their dev
 * server simply do not add it, and nothing ships to production because the plugin
 * only applies to `serve` in `development` mode.
 */

/** URL the dev server serves the overlay module from. */
export const DEVTOOLS_MODULE_PATH = "/@vultro-devtools/client.js";

/** Where the overlay docks on screen. */
export type DevToolsPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left";

/** Options for {@link vultroDevTools}. */
export interface VultroDevToolsOptions {
  /**
   * Turn the overlay off without removing the plugin.
   *
   * Only consulted in development: a build never includes the overlay.
   */
  enabled?: boolean;
  /** Dock corner; defaults to `bottom-right`. */
  position?: DevToolsPosition;
}

/**
 * Absolute path of the overlay module, which the middleware transpiles on demand.
 *
 * The plugin ships as `src/*.ts` in the workspace and as `dist/*.js` in the published
 * package (built with `preserveModules`), so the neighbour file keeps the same name
 * with the compiled extension. Both are probed instead of hardcoding `.ts`.
 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const CLIENT_SOURCE_PATH = existsSync(join(MODULE_DIR, "client.ts"))
  ? join(MODULE_DIR, "client.ts")
  : join(MODULE_DIR, "client.js");

/**
 * Transpile the overlay from TypeScript to a browser module.
 *
 * Vite 8 replaced `transformWithEsbuild` with `transformWithOxc` and deprecated the
 * old one, while the plugin still supports Vite 7. Both are looked up at runtime so
 * one build works against either version without importing a missing export.
 */
async function transpile(source: string, path: string): Promise<{ code: string }> {
  const candidate = vite as unknown as {
    transformWithOxc?: (
      code: string,
      id: string,
      options: object,
    ) => Promise<{ code: string }>;
    transformWithEsbuild?: (
      code: string,
      id: string,
      options: object,
    ) => Promise<{ code: string }>;
  };
  const options = { loader: "ts", target: "es2022" };
  if (candidate.transformWithOxc) {
    return candidate.transformWithOxc(source, path, { lang: "ts", target: "es2022" });
  }
  if (candidate.transformWithEsbuild) {
    return candidate.transformWithEsbuild(source, path, options);
  }
  throw new Error(
    "This Vite version exposes neither transformWithOxc nor transformWithEsbuild",
  );
}

/**
 * Serve and inject the DevTools overlay during development.
 *
 * @param options see {@link VultroDevToolsOptions}
 */
export function vultroDevTools(options: VultroDevToolsOptions = {}): Plugin {
  const { enabled = true, position = "bottom-right" } = options;
  /*
   * `apply: "serve"` already keeps the plugin out of `vite build`, but `vite serve`
   * is also used for production previews and staging runs, where an overlay would
   * be wrong. Both facts are therefore checked in `configResolved`.
   */
  let active = false;

  return {
    name: "vultro:devtools",
    apply: "serve",
    configResolved(config) {
      active = enabled && config.command === "serve" && config.mode === "development";
    },
    transformIndexHtml() {
      if (!active) return [];
      return [
        {
          tag: "script",
          attrs: {
            type: "module",
            src: `${DEVTOOLS_MODULE_PATH}?position=${position}`,
          },
          // Before the app's own scripts: the overlay patches `window.WebSocket`
          // and must do so before the client constructs one.
          injectTo: "head-prepend",
        },
      ];
    },
    configureServer(server) {
      if (!active) return;
      server.middlewares.use(DEVTOOLS_MODULE_PATH, async (_request, response) => {
        try {
          const source = await readFile(CLIENT_SOURCE_PATH, "utf8");
          const transformed = await transpile(source, CLIENT_SOURCE_PATH);
          response.setHeader("Content-Type", "application/javascript; charset=utf-8");
          // Editing the overlay must show up on reload, never from cache.
          response.setHeader("Cache-Control", "no-store");
          response.end(transformed.code);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          response.statusCode = 500;
          response.setHeader("Content-Type", "application/javascript; charset=utf-8");
          response.end(
            `console.error(${JSON.stringify(`Vultro DevTools failed to load: ${message}`)});`,
          );
        }
      });
    },
  };
}
