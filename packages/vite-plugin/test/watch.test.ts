import { describe, expect, test } from "bun:test";
import { CodegenQueue, shouldTriggerCodegen } from "../src/watch.ts";

describe("shouldTriggerCodegen", () => {
  test("源码文件触发，嵌套目录也算", () => {
    expect(shouldTriggerCodegen("messages.ts")).toBe(true);
    expect(shouldTriggerCodegen("admin/users.tsx")).toBe(true);
    expect(shouldTriggerCodegen("lib/helpers.mjs")).toBe(true);
    expect(shouldTriggerCodegen("convex.config.ts")).toBe(true);
  });

  test("生成目录、隐藏目录、测试与声明文件被忽略", () => {
    expect(shouldTriggerCodegen("_generated/api.d.ts")).toBe(false);
    expect(shouldTriggerCodegen("_generated/server.js")).toBe(false);
    expect(shouldTriggerCodegen("node_modules/pkg/index.js")).toBe(false);
    expect(shouldTriggerCodegen(".cache/foo.ts")).toBe(false);
    expect(shouldTriggerCodegen("messages.test.ts")).toBe(false);
    expect(shouldTriggerCodegen("messages.spec.ts")).toBe(false);
    expect(shouldTriggerCodegen("types.d.ts")).toBe(false);
  });

  test("非源码扩展名与目录越界被忽略", () => {
    expect(shouldTriggerCodegen("schema.json")).toBe(false);
    expect(shouldTriggerCodegen("README.md")).toBe(false);
    expect(shouldTriggerCodegen("")).toBe(false);
    expect(shouldTriggerCodegen("../outside.ts")).toBe(false);
    expect(shouldTriggerCodegen("/abs/path.ts")).toBe(false);
  });

  test("Windows 分隔符先归一化", () => {
    expect(shouldTriggerCodegen("admin\\users.ts")).toBe(true);
    expect(shouldTriggerCodegen("_generated\\api.js")).toBe(false);
  });
});

describe("CodegenQueue", () => {
  test("连续事件合并成一次执行", async () => {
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

  test("运行期间的新事件排队，结束后再执行一次且不并发", async () => {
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
          // 第一轮卡住，确保期间能收到新事件。
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        active--;
      },
      onError: () => {},
    });

    queue.schedule();
    // 等第一轮真正开始运行。
    while (runs === 0) await new Promise((resolve) => setTimeout(resolve, 5));

    queue.schedule();
    queue.schedule();
    releaseFirst?.();
    await queue.whenIdle();

    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
    queue.dispose();
  });

  test("单次失败不会让调度器停止", async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const queue = new CodegenQueue({
      debounceMs: 1,
      run: async () => {
        runs++;
        if (runs === 1) throw new Error("schema 暂时写坏了");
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

  test("dispose 后不再执行", async () => {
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
