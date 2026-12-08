import handler from "@tanstack/react-start/server-entry";

/**
 * Combined server entry for frameworkEntry + TanStack Start.
 *
 * This one file is the entry of both frameworks:
 * - TanStack Start auto-detects `src/server.ts` as its custom server entry (it
 *   ships an importable handler at `@tanstack/react-start/server-entry`);
 * - Vultro's `cloudflare.frameworkEntry` points at it, and the Worker entry
 *   Vultro generates leaves requests under `<prefix>` to the Vultro runtime and
 *   forwards the rest here.
 *
 * TanStack's handler deals with static assets (falling back to
 * `env.ASSETS.fetch` internally) and bindings injection itself, so all this has
 * to do is pass Cloudflare's `env` / `ctx` through untouched; no path
 * inspection is needed.
 */
export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    // TanStack's types only declare (request, opts?), but the official
    // Cloudflare example uses `fetch: handler.fetch` directly: at runtime it
    // receives the full (request, env, ctx).
    // @ts-expect-error the handler type does not declare env / ctx.
    return handler.fetch(request, env, ctx);
  },
};
