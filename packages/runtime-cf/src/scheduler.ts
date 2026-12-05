import type { SchedulerDriver, SchedulerDriverContext } from "@vultro/core";
import type { DurableObjectStorageLike } from "./platform.ts";

/**
 * ============================================================================
 * Cloudflare Durable Object alarm 驱动器
 * ============================================================================
 *
 * core 的 cron / scheduled job 只关心「下一次执行时间」；Cloudflare 上真正
 * 的持久化定时器是 DO `storage.setAlarm()`。这个驱动器把两者接起来：
 *
 * - `schedule(runAt)`：设置 alarm，已有更早的 alarm 时不推迟；
 * - `fire()`：DO `alarm()` 到点后执行 `runtime.runDueScheduledJobs()`；
 * - `start()`：DO 冷启动时根据数据库里的 `next_run` 恢复 alarm；
 * - `dispose()`：只标记停止，**不删除 alarm**——DO 被回收后 alarm 仍然
 *   需要保留，平台下次会继续唤醒。
 *
 * 与 Bun / Node 的 `setTimeout` 驱动器不同，alarm 由 Cloudflare 持久化，
 * 进程 / DO 重启不会丢失。
 */

/** 创建 alarm 驱动器时的 DO 侧选项。 */
export interface AlarmSchedulerOptions {
  /**
   * 把设置 alarm 的 Promise 交给 `state.waitUntil()`。
   *
   * `constructor` / `scheduleAlarm` 不在请求上下文里，Cloudflare 要求通过
   * `waitUntil` 延后异步工作，否则可能在 alarm 写入前进入空闲。
   */
  waitUntil?(promise: Promise<unknown>): void;
}

/**
 * 创建 DO alarm 定时任务驱动器。
 *
 * `context` 由 `createRuntimeGraph` 所在适配层提供；`storage` 是 DO 的
 * `state.storage`（只用到 alarm 相关 API）。
 */
export function createAlarmSchedulerDriver(
  context: SchedulerDriverContext,
  storage: DurableObjectStorageLike,
  options: AlarmSchedulerOptions = {},
): SchedulerDriver {
  let disposed = false;
  /** 最近一次 setAlarm 的 Promise；DO alarm 返回前要等它写完。 */
  let pendingAlarm: Promise<void> | undefined;

  /** 实际写 alarm；失败只记录日志，不能影响 mutation / DO 启动。 */
  async function setAlarmAt(runAt: number): Promise<void> {
    if (!storage.setAlarm) return;
    try {
      // 已有更早的 alarm 时保持不动，避免新任务把已排好的唤醒推后。
      if (storage.getAlarm) {
        const existing = await storage.getAlarm();
        if (existing !== null && existing <= runAt) return;
      }
      await storage.setAlarm(Math.max(runAt, Date.now()));
    } catch (error) {
      // alarm 设置失败不应该影响当前请求；下次 DO 启动 / 调度会再次恢复。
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
      // runDue 内部执行完会通过 onSchedule 再调用 schedule()。
      // 如果抛错，让 DO alarm 自己重试（Cloudflare 对 alarm 有重试语义）。
      await context.runDue();
      // alarm() 返回前必须等 setAlarm 完成，否则 DO 可能在写入前进入空闲。
      // 老实现是在 alarm() 里显式 await setAlarmAt(nextRunAt)，这里保持同样
      // 的语义，同时兼容 start() 期间已经发出的 alarm。
      const pending = pendingAlarm;
      pendingAlarm = undefined;
      if (pending) await pending;
    },
    dispose(): void {
      disposed = true;
      // 不要 deleteAlarm：DO 被回收后 alarm 必须保留。
    },
  };
}
