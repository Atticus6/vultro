/**
 * ============================================================================
 * Scheduled job driver (SchedulerDriver)
 * ============================================================================
 *
 * Persistence, due-time calculation, and execution for `convex/crons.ts` and
 * `ctx.scheduler` all live in core; actually waking the process when due is a platform
 * capability:
 *
 * - Cloudflare / Cloud: Durable Object alarm (persistent, survives DO restarts);
 * - Bun / Node: in-process `setTimeout` (restored from the database by `start()` after
 *   restart);
 * - Tests / embedded: you can omit the driver and just call `runDueScheduledJobs()`
 *   manually.
 *
 * The interface lives in core; concrete implementations live in the runtime packages:
 *
 * - `@vultro/runtime-cf` → `createAlarmSchedulerDriver` (DO alarm);
 * - `@vultro/runtime-bun` → `createTimeoutSchedulerDriver` (shared by Bun / Node).
 *
 * This keeps core from pulling timer polling into Cloudflare builds, while local runtimes
 * can also get the same "startup recovery + early-only, never-late" semantics as DO
 * alarms.
 */

/** Driver context for reading / executing jobs, injected by `createSqliteRuntime`. */
export interface SchedulerDriverContext {
  /** Time of the most recent pending task (Unix ms); null if there are no pending tasks. */
  nextRun(): number | null;
  /**
   * Runs all due tasks.
   *
   * Internally, the runtime returns the next scheduled time to the driver via the
   * `onSchedule` callback, so the driver doesn't need to calculate the next time itself.
   */
  runDue(): Promise<{ nextRunAt: number | null }>;
}

/**
 * Platform timer interface.
 *
 * Implementations only need to handle "when to wake up"; core decides whether a task is
 * due and which function to run.
 */
export interface SchedulerDriver {
  /**
   * Called at startup: schedule the first wakeup based on `context.nextRun()`.
   *
   * Tasks that are already overdue should fire immediately (`setTimeout(..., 0)` / an
   * immediate alarm).
   */
  start(): void | Promise<void>;
  /**
   * Called when a new task or cron is added.
   *
   * Implementations must guarantee: if the platform already has an earlier wake time,
   * don't push it back.
   */
  schedule(runAt: number): void | Promise<void>;
  /**
   * Platform tick: run the tasks that are due.
   *
   * On Cloudflare this is called from the DO's `alarm()`; on Bun / Node, from a
   * `setTimeout` callback invocation; once it finishes, the Runtime re-arms the next run
   * through `onSchedule`.
   */
  fire(): Promise<void>;
  /**
   * Stop the driver and clean up in-process resources.
   *
   * The DO alarm implementation **must not** delete the alarm here: after the DO is
   * evicted, it still needs to be retained until the platform next wakes it.
   */
  dispose?(): void | Promise<void>;
}

/** Driver factory that the runtime package passes to `createSqliteRuntime`. */
export type SchedulerDriverFactory = (context: SchedulerDriverContext) => SchedulerDriver;
