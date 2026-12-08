import type { SchedulerDriver, SchedulerDriverContext } from "@vultro/core";

/**
 * ============================================================================
 * In-process scheduled job driver (Bun / Node)
 * ============================================================================
 *
 * Neither Bun nor Node has Durable Object alarms, so an in-process `setTimeout` is the
 * most direct timer. The Node runtime already depends on `@vultro/runtime-bun`'s SQL
 * shape adapter, so the same implementation is reused here instead of writing a second
 * timer state machine.
 *
 * Key semantics:
 *
 * - `start()` restores the next execution time from the database;
 * - `schedule()` may only move a wake-up earlier, never postpone one already scheduled;
 * - the timer is `unref()`ed so it never keeps a CLI / test process alive;
 * - `dispose()` waits for an in-flight `fire()` so no job is still running while the
 *   database closes;
 * - when `runDue()` throws, it retries after one second so a single database failure
 *   does not stall pending jobs forever.
 */

/**
 * Driver based on `setTimeout`.
 *
 * Injected explicitly by `@vultro/runtime-bun` / `@vultro/runtime-node` when the
 * runtime is created; core keeps only the interface so this implementation never ends up
 * in a Cloudflare build.
 */
export function createTimeoutSchedulerDriver(
  context: SchedulerDriverContext,
): SchedulerDriver {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt: number | undefined;
  let disposed = false;
  /** In-flight fire; dispose waits for it so no job runs while the database closes. */
  let inFlight: Promise<void> | undefined;

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    scheduledAt = undefined;
  }

  async function fire(): Promise<void> {
    if (disposed) return;
    const task = (async () => {
      try {
        await context.runDue();
      } catch (error) {
        console.error("[vultro] scheduled job runner failed:", error);
        // Retry after a transient database / executor failure; otherwise pending jobs would stall forever.
        schedule(Date.now() + 1000);
      }
    })();
    inFlight = task;
    try {
      await task;
    } finally {
      if (inFlight === task) inFlight = undefined;
    }
  }

  function schedule(runAt: number): void {
    if (disposed) return;
    // Keep an earlier wake-up untouched; only moving earlier is allowed, never later.
    if (scheduledAt !== undefined && scheduledAt <= runAt) return;
    clearTimer();
    scheduledAt = runAt;
    const delay = Math.max(0, runAt - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      scheduledAt = undefined;
      void fire();
    }, delay);
    // Never block process exit; scheduled jobs must not keep a CLI from terminating.
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  return {
    start(): void {
      const next = context.nextRun();
      if (next !== null) schedule(next);
    },
    schedule,
    fire,
    dispose(): void | Promise<void> {
      disposed = true;
      clearTimer();
      return inFlight;
    },
  };
}
