/**
 * ============================================================================
 * 定时任务驱动器（SchedulerDriver）
 * ============================================================================
 *
 * `convex/crons.ts` 与 `ctx.scheduler` 的持久化、到期计算、执行都属于
 * core；真正「到点唤醒进程」是平台能力：
 *
 * - Cloudflare / Cloud：Durable Object alarm（持久化、可跨 DO 重启）；
 * - Bun / Node：进程内 `setTimeout`（重启后由 `start()` 从数据库恢复）；
 * - 测试 / 嵌入式：可以不传驱动器，只手动调用 `runDueScheduledJobs()`。
 *
 * 接口放在 core，具体实现放在运行时包：
 *
 * - `@vultro/runtime-cf` → `createAlarmSchedulerDriver`（DO alarm）；
 * - `@vultro/runtime-bun` → `createTimeoutSchedulerDriver`（Bun / Node 共用）。
 *
 * 这样 core 不会在 Cloudflare 构建里带进定时器轮询，本地运行时也能拥有
 * 与 DO alarm 相同的「启动恢复 + 只提前不推迟」语义。
 */

/** 驱动器读取 / 执行任务的上下文，由 `createSqliteRuntime` 注入。 */
export interface SchedulerDriverContext {
  /** 最近一个待执行任务的时间（Unix ms）；没有待执行任务时为 null。 */
  nextRun(): number | null;
  /**
   * 执行所有到期任务。
   *
   * Runtime 会在内部通过 `onSchedule` 回调把下一轮时间交回驱动器，因此
   * 驱动器不需要自己再计算下一次。
   */
  runDue(): Promise<{ nextRunAt: number | null }>;
}

/**
 * 平台定时器接口。
 *
 * 实现方只需要关心「何时唤醒」，任务是否到点、执行什么函数由 core 判断。
 */
export interface SchedulerDriver {
  /**
   * 启动时调用：根据 `context.nextRun()` 安排第一次唤醒。
   *
   * 已经过期的任务应立即触发（`setTimeout(..., 0)` / 立即 alarm）。
   */
  start(): void | Promise<void>;
  /**
   * 有新任务或 cron 时调用。
   *
   * 实现必须保证：如果平台已经有一个更早的唤醒时间，不要把它推迟。
   */
  schedule(runAt: number): void | Promise<void>;
  /**
   * 平台到点：执行到期任务。
   *
   * Cloudflare 在 DO `alarm()` 里调用，Bun / Node 在 `setTimeout` 回调里
   * 调用；执行完后 Runtime 会通过 `onSchedule` 重新安排下一次。
   */
  fire(): Promise<void>;
  /**
   * 停止驱动器并清理进程内资源。
   *
   * DO alarm 的实现**不应**在这里删除 alarm：DO 被回收后 alarm 仍然需要
   * 保留，等待平台下次唤醒。
   */
  dispose?(): void | Promise<void>;
}

/** 运行时包传给 `createSqliteRuntime` 的驱动器工厂。 */
export type SchedulerDriverFactory = (context: SchedulerDriverContext) => SchedulerDriver;
