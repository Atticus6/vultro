import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { VultroConvexProvider } from "@vultro/play-shared/src/convex-client";
// Load the @vultro/ui Tailwind / shadcn theme first, then play's own styles, so
// the style sources match the SPA (play-shared/src/client.tsx).
import "@vultro/ui/globals.css";
import "@vultro/play-shared/src/styles.css";

/**
 * Root route of TanStack Start (the HTML document shell).
 *
 * Vultro's API lives under the `/v1` prefix (see vultro.config.ts); the React
 * pages here only own their frontend routes, and the page components connect to
 * the `<prefix>/api/*` backend through `VultroConvexProvider`.
 */
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "color-scheme", content: "dark" },
      { title: "Vultro · Todo List (TanStack Start)" },
    ],
  }),
  component: RootDocument,
});

function RootDocument() {
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body>
        <VultroConvexProvider>
          <Outlet />
        </VultroConvexProvider>
        <Scripts />
      </body>
    </html>
  );
}
