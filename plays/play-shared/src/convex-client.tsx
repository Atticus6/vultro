import { useMemo, type ReactNode } from "react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { ROUTE_PREFIX } from "./route-prefix";

/**
 * Resolve the Convex backend address.
 *
 * Priority: explicit `configuredUrl` > build-time `VITE_CONVEX_URL` >
 * `origin + ROUTE_PREFIX`. `ConvexReactClient` treats this as an origin and
 * appends `/api/<version>/sync`, so passing a prefixed address connects.
 *
 * About `import.meta.env`: it is a Vite-specific injection. The same source is
 * also loaded by `apps/custom` through Bun's HTML bundler, where
 * `import.meta.env` is `undefined` and reading `.VITE_CONVEX_URL` directly throws
 * `Cannot read properties of undefined`. Optional chaining first, then the
 * fallback.
 */
export function resolveConvexAddress(origin: string, configuredUrl?: string): string {
  const fromEnv = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_CONVEX_URL;
  const apiPrefix = ROUTE_PREFIX.trim().replace(/^\/+|\/+$/g, "");
  return configuredUrl ?? fromEnv ?? `${origin}${apiPrefix ? `/${apiPrefix}` : ""}`;
}

/**
 * Create a `ConvexReactClient` connected to a Vultro backend.
 *
 * The backend may be deployed on workers.dev or a custom domain rather than
 * Convex's official `*.convex.cloud`, so the client's default deployment URL
 * check is disabled. When `origin` is omitted it falls back to
 * `window.location.origin` (the shape where one Worker serves both the page and
 * the backend); SSR environments have no window and must pass it explicitly.
 */
export function createConvexClient(origin?: string): ConvexReactClient {
  const resolvedOrigin =
    origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  return new ConvexReactClient(resolveConvexAddress(resolvedOrigin), {
    skipConvexDeploymentUrlCheck: true,
  });
}

/**
 * Generic provider that wraps the Convex context.
 *
 * Reusable by every frontend host (the SPA's `client.tsx`, TanStack Start's root
 * route, ...):
 * - In SSR hosts (TanStack Start / Next.js) client components also render once
 *   on the server, so a `ConvexReactClient` is created here too (the constructor
 *   opens no connection; SSR rendering only calls `getLocalResults`, and the
 *   WebSocket subscription happens in a client effect). Otherwise `useQuery`
 *   would find no client on the server and force the whole tree into client
 *   rendering;
 * - The server has no `window`, so a placeholder origin is used (the server never
 *   sends real requests);
 * - `useMemo` keeps one instance per render pass (including concurrent requests).
 */
export function VultroConvexProvider({ children }: { children: ReactNode }) {
  const client = useMemo(
    () =>
      createConvexClient(
        typeof window !== "undefined" ? window.location.origin : "http://localhost",
      ),
    [],
  );
  return <ConvexProvider client={client}>{children}</ConvexProvider>;
}
