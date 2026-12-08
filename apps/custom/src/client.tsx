/**
 * Browser entry of custom.
 *
 * Why not `@vultro/play-shared/src/client`:
 *
 * The `@source` in that file's `import "@vultro/ui/globals.css"` is written
 * relative to the ui package directory, so compiling from custom would scan
 * unrelated directories. This app uses its own `styles.css` instead (same theme
 * variables as ui, but the scan only covers sources custom actually uses).
 *
 * Apart from the style entry, the mount logic matches
 * `@vultro/play-shared/src/client`.
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "@vultro/play-shared/src/App";
// API prefix shared by backend and frontend (page assets do not follow it).
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";
// Tailwind entry for this app; compiled by bun-plugin-tailwind inside
// Bun.serve (see [serve.static].plugins in bunfig.toml).
import "./styles.css";

/**
 * Connection address.
 *
 * Pages and backend share an origin, so `window.location.origin` is the default;
 * `VITE_CONVEX_URL` can point at another deployment instead. Bun has no Vite
 * `import.meta.env`, hence the optional-chaining fallback.
 *
 * Backend endpoints may live under `ROUTE_PREFIX` (see
 * `play/src/route-prefix.ts`) while page assets stay at the root path.
 * `ConvexReactClient` treats the given address as an origin and appends
 * `/api/<version>/sync`, so the prefix has to be included here.
 */
const configuredUrl = (import.meta as { env?: Record<string, string | undefined> }).env
  ?.VITE_CONVEX_URL;
const apiPrefix = ROUTE_PREFIX.trim().replace(/^\/+|\/+$/g, "");
const address =
  configuredUrl ?? `${window.location.origin}${apiPrefix ? `/${apiPrefix}` : ""}`;

const convex = new ConvexReactClient(address, {
  skipConvexDeploymentUrlCheck: true,
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConvexProvider client={convex}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
