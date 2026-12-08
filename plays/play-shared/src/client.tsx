import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { VultroConvexProvider } from "./convex-client";
// Load @vultro/ui's Tailwind / theme first, then the play's own styles, so the
// page-level rules (mono stack, canvas background, selection) win over the
// package defaults.
import "@vultro/ui/globals.css";
import "./styles.css";

/**
 * React client entry (SPA shape: index.html + #root).
 *
 * - One Worker serves both the page and the backend, so it connects to
 *   `window.location.origin` by default;
 * - When frontend and backend deploy separately, set `VITE_CONVEX_URL` at build
 *   time;
 * - `ConvexReactClient` automatically speaks the `/api/<version>/sync` WebSocket
 *   protocol implemented here, so `useQuery` is a live subscription rather than
 *   polling.
 *
 * Client creation and the provider live in `convex-client.tsx` for non-SPA hosts
 * such as TanStack Start to reuse; this file only mounts into `#root`.
 */
const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <VultroConvexProvider>
      <App />
    </VultroConvexProvider>
  </StrictMode>,
);
