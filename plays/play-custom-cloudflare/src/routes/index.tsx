import { createFileRoute } from "@tanstack/react-router";
import App from "@vultro/play-shared/src/App";

/**
 * Index route: renders the shared Todo / Files app from play-shared directly.
 *
 * Exactly the same business UI as the other play runtime apps; only the frontend
 * host differs: TanStack Start handles SSR plus client hydration here, and the
 * Convex client comes from `VultroConvexProvider` in the root route, connecting
 * to `<prefix>/api/*` (see vultro.config.ts).
 */
export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  return <App />;
}
