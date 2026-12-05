import type { SchedulerDriver, SchedulerDriverContext } from "@vultro/core";

/**
 * ============================================================================
 * 进程内定时任务驱动器（Bun / Node）
 * ============================================================================
 *
 * Bun 与 Node 都没有 Durable Object alarm，进程内 `setTimeout` 就是最直接的
 * 定时器。Node 运行时已经依赖 `@vultro/runtime-bun` 的 SQL 形状适配器，因此
 * 这里复用同一份实现，避免两个包各写一套定时器状态机。
 *
 * 关键语义：
 *
 * - `start()` 从数据库恢复下一个待执行时间；
 * - `schedule()` 只允许提前，不允许把已排好的唤醒推后；
 * - 定时器 `unref()`，不会阻止 CLI / 测试进程退出；
 * - `dispose()` 会等待正在执行的 `fire()`，避免关闭数据库时还有任务在跑；
 * - `runDue()` 抛错时 1 秒后重试，避免一次数据库异常让 pending 任务永久停摆。
 */

/**
 * 基于 `setTimeout` 的驱动器。
 *
 * 由 `@vultro/runtime-bun` / `@vultro/runtime-node` 在创建运行时显式注入；
 * core 只保留接口，不把这段实现带进 Cloudflare 构建。
 */
export function createTimeoutSchedulerDriver(
  context: SchedulerDriverContext,
): SchedulerDriver {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt: number | undefined;
  let disposed = false;
  /** 正在进行中的 fire；dispose 等它结束，避免关闭数据库时还有任务在跑。 */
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
        // 数据库 / 执行器短暂故障后继续尝试；否则 pending 任务会永久停摆。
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
    // 已有更早的唤醒时间时保持不动；只允许提前，不允许推迟。
    if (scheduledAt !== undefined && scheduledAt <= runAt) return;
    clearTimer();
    scheduledAt = runAt;
    const delay = Math.max(0, runAt - Date.now());
    timer = setTimeout(() => {
      timer = undefined;
      scheduledAt = undefined;
      void fire();
    }, delay);
    // 不阻止进程退出；定时任务不应该让 CLI 无法结束。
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
