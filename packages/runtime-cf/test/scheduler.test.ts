import { describe, expect, test } from "bun:test";
import { createAlarmSchedulerDriver } from "../src/scheduler.ts";
import type { DurableObjectStorageLike } from "../src/platform.ts";

/**
 * Cloudflare DO alarm 驱动器测试。
 *
 * 用假的 `storage` 验证 alarm 的提前 / 推迟规则，以及启动恢复、fire 调用
 * 和 dispose 不删除 alarm 的约定；不需要真的启动 workerd。
 */

function createStorage() {
  let alarm: number | null = null;
  const storage: DurableObjectStorageLike = {
    getAlarm: async () => alarm,
    setAlarm: async (scheduledTime) => {
      alarm = scheduledTime;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
  return {
    storage,
    get alarm() {
      return alarm;
    },
  };
}

describe("createAlarmSchedulerDriver", () => {
  test("start 用 nextRun 设置 alarm；更早的 schedule 会提前", async () => {
    const fake = createStorage();
    const pending: Promise<unknown>[] = [];
    const base = Date.now() + 10_000;
    const driver = createAlarmSchedulerDriver(
      { nextRun: () => base, runDue: async () => ({ nextRunAt: null }) },
      fake.storage,
      { waitUntil: (promise) => pending.push(promise) },
    );

    driver.start();
    await Promise.all(pending);
    expect(fake.alarm).toBe(base);

    // 更晚的时间不能推迟已设置的 alarm。
    driver.schedule(base + 10_000);
    await Promise.all(pending.splice(0));
    expect(fake.alarm).toBe(base);

    // 更早的时间要立即提前。
    driver.schedule(base - 5_000);
    await Promise.all(pending.splice(0));
    expect(fake.alarm).toBe(base - 5_000);
  });

  test("fire 调用 runDue；dispose 不删除 alarm", async () => {
    const fake = createStorage();
    const base = Date.now() + 10_000;
    let runs = 0;
    const driver = createAlarmSchedulerDriver(
      {
        nextRun: () => base,
        runDue: async () => {
          runs += 1;
          return { nextRunAt: null };
        },
      },
      fake.storage,
    );

    driver.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await driver.fire();
    expect(runs).toBe(1);

    await driver.dispose?.();
    // DO 被回收后 alarm 仍需保留，等待下次平台唤醒。
    expect(fake.alarm).toBe(base);
  });
});
