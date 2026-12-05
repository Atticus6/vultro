import { describe, expect, test } from "bun:test";
import { createTimeoutSchedulerDriver } from "../src/scheduler.ts";

/**
 * `SchedulerDriver` 的进程内实现测试。
 *
 * 只验证「什么时候唤醒」这一层：任务存储、到期判断和执行属于 Runtime，
 * 这里用假的 context 直接数 `runDue` 调用次数。
 */

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("createTimeoutSchedulerDriver", () => {
  test("start 按 nextRun 触发 runDue", async () => {
    let runs = 0;
    let next: number | null = Date.now() + 10;
    const driver = createTimeoutSchedulerDriver({
      nextRun: () => next,
      runDue: async () => {
        runs += 1;
        next = null;
        return { nextRunAt: null };
      },
    });
    try {
      driver.start();
      await sleep(80);
      expect(runs).toBe(1);
    } finally {
      await driver.dispose?.();
    }
  });

  test("更早的 schedule 会覆盖，较晚的不会推迟已有唤醒", async () => {
    let runs = 0;
    const driver = createTimeoutSchedulerDriver({
      nextRun: () => null,
      runDue: async () => {
        runs += 1;
        return { nextRunAt: null };
      },
    });
    try {
      const now = Date.now();
      driver.schedule(now + 500);
      // 更晚的时间不能把已有 alarm 推后。
      driver.schedule(now + 800);
      // 更早的时间要立即提前。
      driver.schedule(now + 20);
      await sleep(120);
      expect(runs).toBe(1);
    } finally {
      await driver.dispose?.();
    }
  });

  test("dispose 后不再触发", async () => {
    let runs = 0;
    const driver = createTimeoutSchedulerDriver({
      nextRun: () => null,
      runDue: async () => {
        runs += 1;
        return { nextRunAt: null };
      },
    });
    driver.schedule(Date.now() + 10);
    await driver.dispose?.();
    await sleep(60);
    expect(runs).toBe(0);
  });

  test("已过期的 nextRun 会立即触发", async () => {
    let runs = 0;
    const driver = createTimeoutSchedulerDriver({
      nextRun: () => Date.now() - 1000,
      runDue: async () => {
        runs += 1;
        return { nextRunAt: null };
      },
    });
    try {
      driver.start();
      await sleep(60);
      expect(runs).toBe(1);
    } finally {
      await driver.dispose?.();
    }
  });
});
