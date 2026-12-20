import { createAgent, registerTools } from "@ui-sdk/react/agent";

import { requestAgentApproval } from "./agent-approval";

/**
 * The dashboard's ui-sdk agent bridge.
 *
 * It is created at module load, before React renders, because the bridge only hears
 * components as they are created; importing this module first in `main.tsx` keeps
 * every control visible to an agent.
 *
 * Two ways in:
 * - `window.vultroAgent` for scripts and DevTools (`snapshot` / `query` / `act`);
 * - WebMCP `registerTools` where the browser has `document.modelContext`, so the
 *   browser's own agent sees the same three tools. `registerTools` is a no-op
 *   elsewhere.
 *
 * Steps on elements marked `data-agent-confirm` go through the dashboard's
 * `ConfirmDialog` (see `agent-approval.ts` and `components/agent-approval.tsx`);
 * WebMCP's `allow` answers `true` because that dialog has already asked the person.
 */
export const agent = createAgent({
  allow: (step, { signal }) =>
    step.confirm ? requestAgentApproval(step.confirm, { signal }) : true,
});

declare global {
  interface Window {
    /**
     * Agent bridge for the current page, created before React mounts. Read-only
     * convenience for debugging; the same object backs the WebMCP tools.
     */
    vultroAgent?: typeof agent;
  }
}

/** Returned by `registerTools`; kept so a future teardown (tests / HMR) can unregister. */
let unregisterWebMcp: (() => void) | undefined;

if (typeof window !== "undefined") {
  window.vultroAgent = agent;
  try {
    // No-op in browsers without WebMCP; safe to call in every build.
    unregisterWebMcp = registerTools(agent, { allow: () => true });
  } catch (cause) {
    // An unsupported / partially implemented `document.modelContext` must never break the app.
    console.warn("[vultro] WebMCP registration failed", cause);
  }
}

/** Unregister the WebMCP tools (tests and HMR); the `window` bridge stays usable. */
export function stopAgentTools(): void {
  unregisterWebMcp?.();
  unregisterWebMcp = undefined;
}
