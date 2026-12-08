import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

/**
 * Global router instance.
 *
 * TanStack Router scans `src/routes/**` at build time and generates
 * `routeTree.gen.ts`; parent/child relations are not maintained by hand, a new page is just a new file.
 */
export const router = createRouter({
  routeTree,
  // Default scroll behaviour: scroll to top on navigation; back/forward is still restored by popstate.
  defaultPreload: "intent",
  scrollRestoration: true,
});

// Give `Link`'s `to` prop global type checking.
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
