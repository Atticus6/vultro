import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  WorkflowManager,
  cancel,
  cleanup,
  createEvent,
  defineEvent,
  getStatus,
  list,
  listByName,
  listSteps,
  restart,
  sendEvent,
  start,
  vEventId,
  vResultValidator,
  vWorkflowId,
  vWorkflowStep,
  type WorkflowId,
} from "@convex-dev/workflow";
import { makeFunctionReference } from "convex/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  resolveFunctionReference,
} from "@vultro/core";
import {
  componentsManifestPath,
  createTestBackend,
  loadComponentsFromManifest,
  type TestBackend,
} from "@vultro/test";
import { components } from "../convex/_generated/api";

/**
 * 官方 `@convex-dev/workflow` 组件的 API 测试。
 *
 * 测试使用真实的 workflow / workpool / batch-worker 组件模块（由 codegen
 * 落到 `node_modules/.vultro/components.manifest.json`），不 mock 组件内部实现。workflow handler
 * 是官方客户端生成的内部 mutation；测试通过一个轻量 ctx 适配器直接从
 * bun:test 调用客户端 API，再驱动 Vultro 的 scheduler 执行 workpool 循环。
 */

/**
 * 创建 workflow 函数引用。
 *
 * 官方类型要求 `FunctionReference<"mutation", "internal">`；测试里只关心
 * 运行时路径，用 any 放宽可以避免为每个 workflow 重复写泛型。
 */
const workflowRef = (name: string): any => makeFunctionReference(name) as unknown;

const schema = defineSchema({
  runs: defineTable({ text: v.string() }),
});

/** workflow 选项：降低 workpool 日志噪音。 */
const workflow = new WorkflowManager(components.workflow, {
  workpoolOptions: { logLevel: "ERROR" },
} as any);

// --------------------------------------------------------------------------
// workflow step 会调用的 app 函数
// --------------------------------------------------------------------------

const addOne = internalMutation({
  args: { value: v.number() },
  handler: async (_ctx: any, args: { value: number }) => args.value + 1,
});

const readValue = internalQuery({
  args: {},
  handler: async () => 7,
});

const doAction = internalAction({
  args: { value: v.number() },
  handler: async (_ctx: any, args: { value: number }) => args.value * 10,
});

const recordRun = internalMutation({
  args: { text: v.string() },
  handler: async (ctx: any, args: { text: string }) =>
    ctx.db.insert("runs", { text: args.text }),
});

const listRuns = internalQuery({
  args: {},
  handler: async (ctx: any) => ctx.db.query("runs").collect(),
});

const failRun = internalMutation({
  args: { message: v.string() },
  handler: async (_ctx: any, args: { message: string }) => {
    throw new Error(args.message);
  },
});

const recordCompletion = internalMutation({
  args: {
    workflowId: v.string(),
    result: v.any(),
    context: v.optional(v.any()),
  },
  handler: async (ctx: any, args: any) => {
    await ctx.db.insert("runs", {
      text: `complete:${args.workflowId}:${JSON.stringify(args.context)}`,
    });
    return true;
  },
});

// --------------------------------------------------------------------------
// workflow 定义：覆盖 step 的各类 API
// --------------------------------------------------------------------------

const noop = workflow.define({
  args: {},
  handler: async () => "ok",
});

/** 覆盖 runMutation / runQuery / runAction / withOptions / sleep。 */
const stepped = workflow.define({
  args: { value: v.number() },
  handler: async (step, args) => {
    const a = await step.runMutation(workflowRef("workflows:addOne"), {
      value: args.value,
    });
    const b = await step.runQuery(workflowRef("workflows:readValue"), {});
    const c = await step
      .withOptions({
        retry: { maxAttempts: 2, initialBackoffMs: 1, base: 2 },
      })
      .runAction(workflowRef("workflows:doAction"), { value: a });
    await step.sleep(10, { name: "nap" });
    return { a, b, c };
  },
});

/** 覆盖 `define({...}).handler(fn)` 这种不带 handler 的定义方式。 */
const handlerStyle = workflow.define({ args: {} }).handler(async () => "handler-style");

const approvalEvent = defineEvent({
  name: "approval",
  validator: v.object({ approved: v.boolean() }),
});

const approval = workflow.define({
  args: {},
  handler: async (step) => {
    const event = await step.awaitEvent(approvalEvent);
    await step.runMutation(workflowRef("workflows:recordRun"), {
      text: `approved:${event.approved}`,
    });
    return event;
  },
});

const failing = workflow.define({
  args: {},
  handler: async (step) => {
    await step.runMutation(workflowRef("workflows:failRun"), { message: "boom" });
    return null;
  },
});

const nested = workflow.define({
  args: { value: v.number() },
  handler: async (step, args) => {
    const child = await step.runWorkflow(workflowRef("workflows:stepped"), {
      value: args.value,
    });
    return (child as { a: number }).a;
  },
});

const longSleep = workflow.define({
  args: {},
  handler: async (step) => {
    await step.sleep(5_000, { name: "long" });
    return "slept";
  },
});

const moduleExports = {
  addOne,
  readValue,
  doAction,
  recordRun,
  listRuns,
  failRun,
  recordCompletion,
  noop,
  stepped,
  handlerStyle,
  approval,
  failing,
  nested,
  longSleep,
};

async function setup() {
  const runtimeComponents = await loadComponentsFromManifest(
    join(import.meta.dir, "../convex"),
  );
  return createTestBackend({
    modules: { "schema.ts": schema, "workflows.ts": moduleExports },
    components: runtimeComponents as never,
  });
}

/**
 * 轻量 action ctx：把官方客户端发出的组件函数引用转发给 Vultro runtime。
 *
 * 真实的 app action 里这些调用由运行时自动解析；测试里直接构造同样的
 * runQuery / runMutation / runAction 接口，避免为每个 API 都写一层包装函数。
 */
function createClientCtx(t: TestBackend) {
  return {
    runQuery: async (reference: unknown, args?: Record<string, unknown>) => {
      const resolved = resolveFunctionReference(reference);
      return (
        await t.runtime.runQuery(resolved.path, args ?? {}, {
          componentPath: resolved.componentPath,
          rootScoped: resolved.rootScoped,
        })
      ).result;
    },
    runMutation: async (reference: unknown, args?: Record<string, unknown>) => {
      const resolved = resolveFunctionReference(reference);
      return (
        await t.runtime.runMutation(resolved.path, args ?? {}, {
          componentPath: resolved.componentPath,
          rootScoped: resolved.rootScoped,
        })
      ).result;
    },
    runAction: async (reference: unknown, args?: Record<string, unknown>) => {
      const resolved = resolveFunctionReference(reference);
      return (
        await t.runtime.runAction(resolved.path, args ?? {}, {
          componentPath: resolved.componentPath,
          rootScoped: resolved.rootScoped,
        })
      ).result;
    },
    scheduler: {
      runAfter: async (
        _delayMs: number,
        reference: unknown,
        args?: Record<string, unknown>,
      ) => {
        const resolved = resolveFunctionReference(reference);
        await t.runtime.runAction(resolved.path, args ?? {}, {
          componentPath: resolved.componentPath,
          rootScoped: resolved.rootScoped,
        });
        return `test_${Math.random()}`;
      },
    },
  };
}

/**
 * 驱动 workpool 循环直到 workflow 结束。
 *
 * workpool 的 sleep / 完成为真实时间，所以每轮都等待一小段时间；把
 * scheduler 的 now 调快可以立即执行 loop 任务，避免依赖 25ms 的 debounce。
 */
async function drive(
  t: TestBackend,
  ctx: ReturnType<typeof createClientCtx>,
  workflowId: WorkflowId,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await t.runtime.runDueScheduledJobs(Date.now() + 300_000);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const status = await getStatus(ctx, components.workflow, workflowId);
    if (status.type !== "inProgress") return status;
  }
  throw new Error(`workflow ${workflowId} did not finish in ${timeoutMs}ms`);
}

describe("@convex-dev/workflow 组件 API", () => {
  test("defineWorkflow / start / getStatus：无 step 的 workflow 直接完成", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:noop"), {});
      const status = await drive(t, ctx, workflowId);
      expect(status).toEqual({ type: "completed", result: "ok" });
      expect((await getStatus(ctx, components.workflow, workflowId)).type).toBe(
        "completed",
      );
    } finally {
      await t.close();
    }
  });

  test("runMutation / runQuery / runAction / withOptions / sleep 全部写入 journal", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:stepped"), {
        value: 1,
      });
      const status = await drive(t, ctx, workflowId);
      expect(status).toEqual({
        type: "completed",
        result: { a: 2, b: 7, c: 20 },
      });

      const steps = await workflow.listSteps(ctx, workflowId);
      expect(steps.page.map((step) => step.name)).toEqual([
        "workflows:addOne",
        "workflows:readValue",
        "workflows:doAction",
        "nap",
      ]);
      expect(steps.page.map((step) => step.runResult?.kind)).toEqual([
        "success",
        "success",
        "success",
        "success",
      ]);

      const desc = await listSteps(ctx, components.workflow, workflowId, {
        order: "desc",
        paginationOpts: { numItems: 2, cursor: null },
      });
      expect(desc.page.map((step) => step.name)).toEqual(["nap", "workflows:doAction"]);
      expect(desc.isDone).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("define({...}).handler(fn) 写法可用", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(
        ctx,
        workflowRef("workflows:handlerStyle"),
        {},
      );
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: "handler-style",
      });
    } finally {
      await t.close();
    }
  });

  test("startAsync 通过 scheduler 异步启动", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await start(
        ctx,
        workflowRef("workflows:noop"),
        {},
        { startAsync: true },
      );
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: "ok",
      });
    } finally {
      await t.close();
    }
  });

  test("awaitEvent + sendEvent（按名称）", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:approval"), {});
      expect((await workflow.status(ctx, workflowId)).type).toBe("inProgress");

      await workflow.sendEvent(ctx, {
        workflowId,
        name: approvalEvent.name,
        validator: approvalEvent.validator,
        value: { approved: true },
      });
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: { approved: true },
      });

      const runs = await t.query<Array<{ text: string }>>("workflows:listRuns");
      expect(runs).toEqual([expect.objectContaining({ text: "approved:true" })]);
    } finally {
      await t.close();
    }
  });

  test("sendEvent(error) 会让 workflow 失败", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:approval"), {});
      await sendEvent(ctx, components.workflow, {
        workflowId,
        name: approvalEvent.name,
        error: "denied by reviewer",
      });
      const status = await drive(t, ctx, workflowId);
      expect(status.type).toBe("failed");
      if (status.type === "failed") {
        expect(status.error).toContain("denied by reviewer");
      }
    } finally {
      await t.close();
    }
  });

  test("createEvent + sendEvent（按 id）", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:approval"), {});
      const eventId = await workflow.createEvent(ctx, {
        workflowId,
        name: "extra-event",
      });
      const secondId = await createEvent(ctx, components.workflow, {
        workflowId,
        name: "second-event",
      });
      expect(secondId).not.toBe(eventId);
      const sentId = await sendEvent(ctx, components.workflow, {
        id: eventId,
        name: "extra-event",
        value: { approved: false },
      });
      expect(sentId).toBe(eventId);
      await cancel(ctx, components.workflow, workflowId);
    } finally {
      await t.close();
    }
  });

  test("失败的 workflow 状态与 step 结果", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:failing"), {});
      const status = await drive(t, ctx, workflowId);
      expect(status.type).toBe("failed");
      if (status.type === "failed") expect(status.error).toContain("boom");
      const steps = await workflow.listSteps(ctx, workflowId);
      expect(steps.page[0]?.runResult?.kind).toBe("failed");
    } finally {
      await t.close();
    }
  });

  test("restart 从指定 step 重放（startAsync）", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:stepped"), {
        value: 3,
      });
      await drive(t, ctx, workflowId);
      const before = await listSteps(ctx, components.workflow, workflowId);
      expect(before.page).toHaveLength(4);

      await restart(ctx, components.workflow, workflowId, {
        from: "nap",
      });
      const status = await drive(t, ctx, workflowId);
      expect(status).toEqual({
        type: "completed",
        result: { a: 4, b: 7, c: 40 },
      });
      const after = await workflow.listSteps(ctx, workflowId);
      // 从 nap 开始删除并重放，前面的 step 仍然保留。
      expect(after.page.map((step) => step.name)).toEqual([
        "workflows:addOne",
        "workflows:readValue",
        "workflows:doAction",
        "nap",
      ]);

      // WorkflowManager 上的 restart 与独立函数等价。
      await workflow.restart(ctx, workflowId, {
        from: 0,
      });
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: { a: 4, b: 7, c: 40 },
      });
    } finally {
      await t.close();
    }
  });

  test("cancel 取消仍在运行的 workflow", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(
        ctx,
        workflowRef("workflows:longSleep"),
        {},
      );
      await workflow.cancel(ctx, workflowId);
      expect(await workflow.status(ctx, workflowId)).toEqual({
        type: "canceled",
      });
    } finally {
      await t.close();
    }
  });

  test("nested workflow / step.runWorkflow", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(ctx, workflowRef("workflows:nested"), {
        value: 5,
      });
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: 6,
      });
    } finally {
      await t.close();
    }
  });

  test("list / listByName / listSteps / cleanup", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const first = await workflow.start(ctx, workflowRef("workflows:noop"), {});
      const second = await workflow.start(ctx, workflowRef("workflows:noop"), {});
      await drive(t, ctx, first);
      await drive(t, ctx, second);

      const page = await list(ctx, components.workflow, {
        order: "desc",
        paginationOpts: { numItems: 1, cursor: null },
      });
      expect(page.page).toHaveLength(1);
      expect(page.isDone).toBe(false);
      expect(page.continueCursor).not.toBe("");

      const byName = await listByName(ctx, components.workflow, "workflows:noop", {
        order: "asc",
        paginationOpts: { numItems: 10, cursor: null },
      });
      expect(byName.page).toHaveLength(2);
      expect(
        byName.page.every((item: { name?: string }) => item.name === "workflows:noop"),
      ).toBe(true);

      const managerPage = await workflow.listByName(ctx, "workflows:noop", {
        paginationOpts: { numItems: 1, cursor: null },
      });
      expect(managerPage.page).toHaveLength(1);
      const managerList = await workflow.list(ctx, {
        paginationOpts: { numItems: 1, cursor: null },
      });
      expect(managerList.page).toHaveLength(1);

      expect(await cleanup(ctx, components.workflow, first)).toBe(true);
      expect(await workflow.cleanup(ctx, first)).toBe(false);
      await expect(getStatus(ctx, components.workflow, first)).rejects.toThrow(
        "not found",
      );
    } finally {
      await t.close();
    }
  });

  test("onComplete 回调与 context", async () => {
    const t = await setup();
    try {
      const ctx = createClientCtx(t);
      const workflowId = await workflow.start(
        ctx,
        workflowRef("workflows:noop"),
        {},
        {
          onComplete: workflowRef("workflows:recordCompletion"),
          context: { source: "test" },
        },
      );
      expect(await drive(t, ctx, workflowId)).toEqual({
        type: "completed",
        result: "ok",
      });
      const runs = await t.query<Array<{ text: string }>>("workflows:listRuns");
      expect(runs).toEqual([
        expect.objectContaining({
          text: `complete:${workflowId}:{"source":"test"}`,
        }),
      ]);
    } finally {
      await t.close();
    }
  });

  test("导出的校验器与 defineEvent", () => {
    expect(vWorkflowId).toBeDefined();
    expect(vEventId).toBeDefined();
    expect(vWorkflowStep).toBeDefined();
    expect(vResultValidator).toBeDefined();
    expect(approvalEvent.name).toBe("approval");
    expect(approvalEvent.validator).toBeDefined();
  });
});
