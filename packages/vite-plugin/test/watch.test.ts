import { describe, expect, test } from "bun:test";
import { CodegenQueue, shouldTriggerCodegen } from "../src/watch.ts";

describe("shouldTriggerCodegen", () => {
  test("source files trigger, nested directories included", () => {
    expect(shouldTriggerCodegen("messages.ts")).toBe(true);
    expect(shouldTriggerCodegen("admin/users.tsx")).toBe(true);
    expect(shouldTriggerCodegen("lib/helpers.mjs")).toBe(true);
    expect(shouldTriggerCodegen("convex.config.ts")).toBe(true);
  });

  test("the generated directory, hidden directories, tests and declarations are ignored", () => {
    expect(shouldTriggerCodegen("_generated/api.d.ts")).toBe(false);
    expect(shouldTriggerCodegen("_generated/server.js")).toBe(false);
    expect(shouldTriggerCodegen("node_modules/pkg/index.js")).toBe(false);
    expect(shouldTriggerCodegen(".cache/foo.ts")).toBe(false);
    expect(shouldTriggerCodegen("messages.test.ts")).toBe(false);
    expect(shouldTriggerCodegen("messages.spec.ts")).toBe(false);
    expect(shouldTriggerCodegen("types.d.ts")).toBe(false);
  });

  test("non-source extensions and paths escaping the directory are ignored", () => {
    expect(shouldTriggerCodegen("schema.json")).toBe(false);
    expect(shouldTriggerCodegen("README.md")).toBe(false);
    expect(shouldTriggerCodegen("")).toBe(false);
    expect(shouldTriggerCodegen("../outside.ts")).toBe(false);
    expect(shouldTriggerCodegen("/abs/path.ts")).toBe(false);
  });

  test("Windows separators are normalized first", () => {
    expect(shouldTriggerCodegen("admin\\users.ts")).toBe(true);
    expect(shouldTriggerCodegen("_generated\\api.js")).toBe(false);
  });
});

describe("CodegenQueue", () => {
  test("a burst of events is merged into a single run", async () => {
    let runs = 0;
    const queue = new CodegenQueue({
      debounceMs: 10,
      run: async () => {
        runs++;
      },
      onError: () => {},
    });

    queue.schedule();
    queue.schedule();
    queue.schedule();
    await queue.whenIdle();

    expect(runs).toBe(1);
    queue.dispose();
  });

  test("events arriving during a run queue up for one more run afterwards, never concurrently", async () => {
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    let releaseFirst: (() => void) | undefined;

    const queue = new CodegenQueue({
      debounceMs: 1,
      run: async () => {
        runs++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (runs === 1) {
          // Hold the first round open so new events can arrive during it.
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        active--;
      },
      onError: () => {},
    });

    queue.schedule();
    // Wait until the first round has really started.
    while (runs === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    queue.schedule();
    queue.schedule();
    releaseFirst?.();
    await queue.whenIdle();

    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
    queue.dispose();
  });

  test("a single failure does not stop the scheduler", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const queue = new CodegenQueue({
      debounceMs: 1,
      run: async () => {
        runs++;
        if (runs === 1) throw new Error("schema is temporarily broken");
      },
      onError: (error) => errors.push(error),
    });

    queue.schedule();
    await queue.whenIdle();
    expect(errors).toHaveLength(1);

    queue.schedule();
    await queue.whenIdle();
    expect(runs).toBe(2);
    queue.dispose();
  });

  test("nothing runs after dispose", async () => {
    let runs = 0;
    const queue = new CodegenQueue({
      debounceMs: 5,
      run: async () => {
        runs++;
      },
      onError: () => {},
    });

    queue.schedule();
    queue.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toBe(0);
  });
});
