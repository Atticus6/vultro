import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";

/**
 * Compatibility deep link for the official `/settings/pause-deployment`.
 *
 * Real pausing is managed by the deployment platform in Vultro (see the General page), so this
 * route only redirects the old address to the matching section on General, keeping bookmarks /
 * docs links from 404ing.
 */
export const Route = createFileRoute("/settings/pause-deployment")({
  component: PauseDeploymentRedirect,
});

function PauseDeploymentRedirect() {
  const navigate = Route.useNavigate();
  useEffect(() => {
    void navigate({ to: "/settings", replace: true });
  }, [navigate]);
  return null;
}
