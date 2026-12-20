// Create the agent bridge before React renders: it only hears components as they are made.
import "./lib/agent";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { router } from "./router";
import { applyInitialLocale, I18nProvider } from "./lib/i18n";
import { applyInitialTheme } from "./lib/theme";
import "./styles.css";

/**
 * Dashboard client entry point.
 *
 * The Vultro self-hosted dashboard is a pure SPA: it does not know its build target and only
 * connects to the deployment entered on the login page. Routing, deployment connection and
 * theme are created by their own Provider / Router; `main.tsx` only mounts them.
 */
// Apply theme and language before React mounts to avoid a white flash and a wrong `html lang`.
applyInitialTheme();
applyInitialLocale();

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    {/* Providers sit outside the router so the login gate and error boundary can read the language. */}
    <I18nProvider>
      <RouterProvider router={router} />
    </I18nProvider>
  </StrictMode>,
);
