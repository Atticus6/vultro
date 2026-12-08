import { describe, expect, test } from "bun:test";
import { createTimeoutSchedulerDriver } from "../src/scheduler.ts";

/**
 * Tests for the in-process `SchedulerDriver` implementation.
 *
 * Only the "when to wake up" layer is verified: task storage, due checks and execution
 * belong to the Runtime, so a fake context simply counts `runDue` calls here.
 */

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("createTimeoutSchedulerDriver", () => {
  test("start triggers runDue according to nextRun", async () => {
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

  test("an earlier schedule overrides, a later one does not postpone an existing wake-up", async () => {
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
      // A later time must not push an existing alarm back.
      driver.schedule(now + 800);
      // An earlier time must be moved forward immediately.
      driver.schedule(now + 20);
      await sleep(120);
      expect(runs).toBe(1);
    } finally {
      await driver.dispose?.();
    }
  });

  test("nothing triggers after dispose", async () => {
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

  test("an already overdue nextRun triggers immediately", async () => {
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
