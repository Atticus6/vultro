import { describe, expect, test } from "bun:test";
import { createAlarmSchedulerDriver } from "../src/scheduler.ts";
import type { DurableObjectStorageLike } from "../src/platform.ts";

/**
 * Tests for the Cloudflare DO alarm driver.
 *
 * A fake `storage` verifies the alarm advance / postpone rules as well as startup
 * restore, the `fire` call and the convention that `dispose` does not delete the alarm;
 * workerd does not need to be started.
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
  test("start sets the alarm from nextRun; an earlier schedule moves it forward", async () => {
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

    // A later time must not postpone an alarm that is already set.
    driver.schedule(base + 10_000);
    await Promise.all(pending.splice(0));
    expect(fake.alarm).toBe(base);

    // An earlier time must be moved forward immediately.
    driver.schedule(base - 5_000);
    await Promise.all(pending.splice(0));
    expect(fake.alarm).toBe(base - 5_000);
  });

  test("fire calls runDue; dispose does not delete the alarm", async () => {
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
    // The alarm must survive DO eviction and wait for the platform to wake it again.
    expect(fake.alarm).toBe(base);
  });
});
