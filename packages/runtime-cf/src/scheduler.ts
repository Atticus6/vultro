import type { SchedulerDriver, SchedulerDriverContext } from "@vultro/core";
import type { DurableObjectStorageLike } from "./platform.ts";

/**
 * ============================================================================
 * Cloudflare Durable Object alarm driver
 * ============================================================================
 *
 * core's cron / scheduled jobs only care about "the next execution time"; the real
 * persistent timer on Cloudflare is the DO `storage.setAlarm()`. This driver connects
 * the two:
 *
 * - `schedule(runAt)`: set the alarm, without postponing an already earlier alarm;
 * - `fire()`: after the DO `alarm()` fires, run `runtime.runDueScheduledJobs()`;
 * - `start()`: on DO cold start, restore the alarm from `next_run` in the database;
 * - `dispose()`: only marks the driver as stopped and **does not delete the alarm** —
 *   the alarm must survive DO eviction so the platform wakes the DO again later.
 *
 * Unlike the Bun / Node `setTimeout` driver, alarms are persisted by Cloudflare and
 * are not lost when the process / DO restarts.
 */

/** DO-side options for creating the alarm driver. */
export interface AlarmSchedulerOptions {
  /**
   * Hand the alarm-setting promise to `state.waitUntil()`.
   *
   * `constructor` / `scheduleAlarm` do not run inside a request context, and
   * Cloudflare requires async work to be deferred through `waitUntil`; otherwise the
   * object may go idle before the alarm is written.
   */
  waitUntil?(promise: Promise<unknown>): void;
}

/**
 * Creates the DO alarm scheduler driver.
 *
 * `context` is provided by the adapter layer that owns `createRuntimeGraph`;
 * `storage` is the DO's `state.storage` (only the alarm-related APIs are used).
 */
export function createAlarmSchedulerDriver(
  context: SchedulerDriverContext,
  storage: DurableObjectStorageLike,
  options: AlarmSchedulerOptions = {},
): SchedulerDriver {
  let disposed = false;
  /** Promise of the most recent setAlarm call; must settle before the alarm returns. */
  let pendingAlarm: Promise<void> | undefined;

  /** Actually writes the alarm; failures are only logged so mutation / DO startup keep working. */
  async function setAlarmAt(runAt: number): Promise<void> {
    if (!storage.setAlarm) return;
    try {
      // Keep an already earlier alarm untouched so a new job cannot push back a
      // wake-up that is already scheduled.
      if (storage.getAlarm) {
        const existing = await storage.getAlarm();
        if (existing !== null && existing <= runAt) return;
      }
      await storage.setAlarm(Math.max(runAt, Date.now()));
    } catch (error) {
      // A failed alarm write must not affect the current request; the next DO start /
      // schedule will restore it again.
      console.error("Failed to schedule VultroDO alarm:", error);
    }
  }

  function schedule(runAt: number): void {
    if (disposed) return;
    const promise = setAlarmAt(runAt);
    pendingAlarm = promise;
    options.waitUntil?.(promise);
  }

  return {
    start(): void {
      const next = context.nextRun();
      if (next !== null) schedule(next);
    },
    schedule,
    async fire(): Promise<void> {
      if (disposed) return;
      // runDue calls schedule() again through onSchedule once it finishes.
      // If it throws, let the DO alarm retry on its own (Cloudflare retries alarms).
      await context.runDue();
      // setAlarm must finish before alarm() returns, otherwise the DO may go idle
      // before the write lands. The previous implementation explicitly awaited
      // setAlarmAt(nextRunAt) inside alarm(); this keeps the same semantics while also
      // covering an alarm already issued during start().
      const pending = pendingAlarm;
      pendingAlarm = undefined;
      if (pending) await pending;
    },
    dispose(): void {
      disposed = true;
      // Do not call deleteAlarm: the alarm must be kept after the DO is evicted.
    },
  };
}
