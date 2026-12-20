/**
 * Approval queue for agent steps the page marks with `data-agent-confirm`.
 *
 * ui-sdk's bridge calls `allow(step, { signal })` before a step runs. A step whose
 * element (or ancestor) carries `data-agent-confirm` reaches the bridge with
 * `step.confirm` set to that sentence; we park it here and let the app show its own
 * `ConfirmDialog`, so the person approves in the dashboard's UI instead of
 * `window.confirm`.
 *
 * The queue is deliberately framework-free so it can be unit tested under
 * `bun:test` without a DOM; React subscribes through `useSyncExternalStore`.
 */

/** One waiting confirmation; `settle` resolves the bridge's `allow` promise once. */
export type AgentApproval = {
  /** Monotonic id; `resolveAgentApproval` looks entries up by it. */
  id: number;
  /** The sentence from `data-agent-confirm`, written for the person. */
  message: string;
  /** Resolve the waiting step; repeated calls are ignored. */
  settle: (approved: boolean) => void;
};

/** Next approval id; module-local and reset with the page. */
let nextId = 1;

/** FIFO queue: the oldest pending confirmation is the one shown. */
const queue: AgentApproval[] = [];

/** Components re-render when an entry is added, settled or removed. */
const listeners = new Set<() => void>();

/** Wake every subscriber; called after each queue mutation. */
function emit(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to queue changes for `useSyncExternalStore`; returns the unsubscribe. */
export function subscribeAgentApprovals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The confirmation the app should show, or `null` when no agent step is waiting. */
export function currentAgentApproval(): AgentApproval | null {
  return queue[0] ?? null;
}

/**
 * Park a confirmation request and wait for a person's answer.
 *
 * `signal` comes from the bridge: it aborts when the step stops waiting (timeout,
 * cancellation or a newer request). In that case the promise resolves `false`
 * and the dialog closes, so no stale prompt stays on screen.
 */
export function requestAgentApproval(
  message: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    const id = nextId++;
    let settled = false;

    const settle = (approved: boolean): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      const index = queue.findIndex((entry) => entry.id === id);
      if (index >= 0) queue.splice(index, 1);
      emit();
      resolve(approved);
    };

    const onAbort = (): void => settle(false);

    if (options.signal?.aborted) {
      // The step already gave up before the dialog could open.
      settle(false);
      return;
    }

    options.signal?.addEventListener("abort", onAbort, { once: true });
    queue.push({ id, message, settle });
    emit();
  });
}

/** Answer the confirmation with `id`; unknown ids are ignored (already settled). */
export function resolveAgentApproval(id: number, approved: boolean): void {
  const entry = queue.find((candidate) => candidate.id === id);
  entry?.settle(approved);
}
