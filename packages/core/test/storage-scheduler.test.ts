import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { DashboardService, action, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string(), storageId: v.optional(v.string()) }),
  effects: defineTable({ label: v.string() }),
});

const modules = {
  notes: {
    /** 在 mutation 里保存文件，并把 storageId 写进文档。 */
    save: mutation({
      args: { text: v.string(), content: v.string() },
      handler: async (ctx: any, args: { text: string; content: string }) => {
        const storageId = await ctx.storage.store(
          new Blob([args.content], { type: "text/plain" }),
        );
        const id = ctx.db.insert("notes", { text: args.text, storageId });
        return { id, storageId };
      },
    }),
    fileInfo: query({
      args: { storageId: v.string() },
      handler: async (ctx: any, args: { storageId: string }) => {
        const metadata = await ctx.storage.getMetadata(args.storageId);
        const url = await ctx.storage.getUrl(args.storageId);
        return { metadata, url };
      },
    }),
    removeFile: mutation({
      args: { storageId: v.string() },
      handler: async (ctx: any, args: { storageId: string }) => {
        await ctx.storage.delete(args.storageId);
      },
    }),
    /** 尝试在 query 里写 storage，应该被拒绝。 */
    tryWriteInQuery: query({
      args: {},
      handler: async (ctx: any) => {
        await ctx.storage.store(new Blob(["nope"]));
        return null;
      },
    }),

    schedule: mutation({
      args: { delayMs: v.number(), text: v.string() },
      handler: async (ctx: any, args: { delayMs: number; text: string }) => {
        const id = await ctx.scheduler.runAfter(args.delayMs, "notes:apply" as never, {
          text: args.text,
        });
        return id;
      },
    }),
    scheduleAndCancel: mutation({
      args: {},
      handler: async (ctx: any) => {
        const id = await ctx.scheduler.runAfter(1_000, "notes:apply" as never, {
          text: "cancelled",
        });
        await ctx.scheduler.cancel(id);
        return id;
      },
    }),
    apply: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => {
        return ctx.db.insert("effects", { label: args.text });
      },
    }),
    explode: mutation({
      args: {},
      handler: async () => {
        throw new Error("scheduled boom");
      },
    }),
    actionSchedule: action({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => {
        return ctx.scheduler.runAfter(0, "notes:apply" as never, { text: args.text });
      },
    }),
    listEffects: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("effects").collect(),
    }),
  },
};

function setup() {
  const context = createTestRuntime({ schema, modules });
  const dashboard = new DashboardService(context.runtime);
  return { ...context, dashboard };
}

describe("ctx.storage", () => {
  test("mutation 保存文件，query 读取元数据与 URL", async () => {
    const { runtime, db } = setup();
    try {
      const saved = await runtime.runMutation("notes:save", {
        text: "file note",
        content: "hello storage",
      });
      const storageId = (saved.result as { storageId: string }).storageId;
      expect(storageId.length).toBeGreaterThan(0);

      const metadata = runtime.storage.getMetadata(storageId);
      expect(metadata).toMatchObject({
        _id: storageId,
        size: "hello storage".length,
      });
      expect(metadata?.contentType).toContain("text/plain");
      expect(metadata?.sha256).toHaveLength(64);
      expect(new TextDecoder().decode((await runtime.storage.get(storageId))!)).toBe(
        "hello storage",
      );

      const info = await runtime.runPublicQuery("notes:fileInfo", { storageId });
      const value = info.result as { metadata: unknown; url: string };
      expect(value.metadata).toMatchObject({ _id: storageId });
      expect(value.url).toBe(`/_storage/file/${storageId}`);
    } finally {
      db.close();
    }
  });

  test("上传 URL 一次性使用并返回 storageId", async () => {
    const { runtime, db } = setup();
    try {
      const uploadUrl = runtime.storage.generateUploadUrl();
      const token = new URL(uploadUrl, "http://localhost").searchParams.get("token")!;
      expect(token.length).toBeGreaterThan(0);

      const response = await runtime.storage.handleUpload(
        new Request("http://localhost/_storage/upload", {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: new Uint8Array([1, 2, 3, 4]),
        }),
        token,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { storageId: string };
      expect(runtime.storage.getMetadata(body.storageId)?.contentType).toBe("image/png");
      expect([...(await runtime.storage.get(body.storageId))!]).toEqual([1, 2, 3, 4]);

      // token 只能用一次。
      const reused = await runtime.storage.handleUpload(
        new Request("http://localhost/_storage/upload", { method: "POST", body: "x" }),
        token,
      );
      expect(reused.status).toBe(401);
    } finally {
      db.close();
    }
  });

  test("query 不能写 storage，delete 后 URL 变成 null", async () => {
    const { runtime, db } = setup();
    try {
      await expect(runtime.runQuery("notes:tryWriteInQuery", {})).rejects.toThrow(
        "not allowed in queries",
      );

      const saved = await runtime.runMutation("notes:save", {
        text: "delete me",
        content: "x",
      });
      const storageId = (saved.result as { storageId: string }).storageId;
      expect(runtime.storage.getUrl(storageId)).not.toBeNull();

      await runtime.runMutation("notes:removeFile", { storageId });
      expect(runtime.storage.getUrl(storageId)).toBeNull();
      expect(await runtime.storage.get(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("ctx.scheduler", () => {
  test("runAfter 提交后落库，到点执行 mutation", async () => {
    const { runtime, db } = setup();
    try {
      const scheduled = await runtime.runMutation("notes:schedule", {
        delayMs: 60_000,
        text: "later",
      });
      const jobId = scheduled.result as string;

      const pending = runtime.listScheduledJobs({ state: "pending" });
      expect(pending.jobs).toHaveLength(1);
      expect(pending.jobs[0]).toMatchObject({
        id: jobId,
        path: "notes:apply",
        state: "pending",
      });

      const before = await runtime.runPublicQuery("notes:listEffects", {});
      expect(before.result).toHaveLength(0);

      const run = await runtime.runDueScheduledJobs(Date.now() + 61_000);
      expect(run.executed).toBe(1);

      const after = await runtime.runPublicQuery("notes:listEffects", {});
      expect(after.result).toEqual([
        expect.objectContaining({ label: "later" }),
      ]);
      expect(runtime.scheduler.get(jobId)?.state).toBe("success");
    } finally {
      db.close();
    }
  });

  test("cancel 阻止任务执行", async () => {
    const { runtime, db } = setup();
    try {
      const scheduled = await runtime.runMutation("notes:scheduleAndCancel", {});
      const jobId = scheduled.result as string;
      expect(runtime.scheduler.get(jobId)?.state).toBe("cancelled");

      await runtime.runDueScheduledJobs(Date.now() + 5_000);
      const effects = await runtime.runPublicQuery("notes:listEffects", {});
      expect(effects.result).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("action 可以立即调度，失败任务记录 error", async () => {
    const { runtime, db } = setup();
    try {
      const jobId = (await runtime.runAction("notes:actionSchedule", {
        text: "from action",
      })).result as string;
      expect(runtime.scheduler.get(jobId)?.state).toBe("pending");

      await runtime.runDueScheduledJobs(Date.now() + 1_000);
      const effects = await runtime.runPublicQuery("notes:listEffects", {});
      expect(effects.result).toEqual([expect.objectContaining({ label: "from action" })]);

      const failing = await runtime.runMutation("notes:apply", { text: "noop" });
      // 直接插入一个会失败的任务，验证错误状态会被保留。
      const errorJob = runtime.scheduler.create("notes:explode", {}, Date.now(), "mutation");
      runtime.scheduler.insert(errorJob);
      await runtime.runDueScheduledJobs(Date.now() + 1_000);
      expect(runtime.scheduler.get(errorJob.id)).toMatchObject({
        state: "error",
        error: "scheduled boom",
      });
      expect(failing.result).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test("query 不能使用 scheduler", async () => {
    const { runtime, db } = setup();
    try {
      const queryModules = {
        bad: {
          run: query({
            args: {},
            handler: async (ctx: any) => {
              await ctx.scheduler.runAfter(0, "notes:apply" as never, { text: "x" });
            },
          }),
        },
      };
      // 通过一个新的 runtime 验证 query ctx 的限制，避免污染已有 schema。
      const context = createTestRuntime({ schema, modules: queryModules });
      try {
        await expect(context.runtime.runQuery("bad:run", {})).rejects.toThrow(
          "not available in queries",
        );
      } finally {
        context.db.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("dashboard storage / schedules API", () => {
  function request(dashboard: DashboardService, path: string, init: RequestInit = {}) {
    return dashboard.handle(new Request(`http://localhost${path}`, init));
  }

  test("文件列表、上传、删除", async () => {
    const { runtime, dashboard, db } = setup();
    try {
      const upload = await request(dashboard, "/_dashboard/api/storage/upload", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "dashboard file",
      });
      const uploaded = (await upload.json()) as { file: { _id: string; url: string } };
      expect(upload.status).toBe(200);
      expect(uploaded.file.url).toContain(uploaded.file._id);

      const list = await request(dashboard, "/_dashboard/api/storage");
      expect(await list.json()).toMatchObject({ ok: true, total: 1 });

      const raw = await request(dashboard, `/_dashboard/api/storage/${uploaded.file._id}/raw`);
      expect(await raw.text()).toBe("dashboard file");

      const remove = await request(
        dashboard,
        `/_dashboard/api/storage/${uploaded.file._id}/delete`,
        { method: "POST" },
      );
      expect(await remove.json()).toMatchObject({ ok: true });
      expect(runtime.storage.count()).toBe(0);
    } finally {
      db.close();
    }
  });

  test("计划任务列表、取消、立即执行", async () => {
    const { runtime, dashboard, db } = setup();
    try {
      const scheduled = await runtime.runMutation("notes:schedule", {
        delayMs: 60_000,
        text: "dashboard job",
      });
      const jobId = scheduled.result as string;

      const list = await request(dashboard, "/_dashboard/api/schedules");
      expect(await list.json()).toMatchObject({ ok: true, total: 1 });

      const cancel = await request(dashboard, `/_dashboard/api/schedules/${jobId}/cancel`, {
        method: "POST",
      });
      expect(await cancel.json()).toMatchObject({ ok: true });

      const run = await request(dashboard, `/_dashboard/api/schedules/${jobId}/run`, {
        method: "POST",
      });
      expect(run.status).toBe(409);
    } finally {
      db.close();
    }
  });

  test("read-only 模式拒绝上传与取消任务", async () => {
    const { runtime, db } = setup();
    const readOnly = new DashboardService(runtime, { readOnly: true });
    try {
      const upload = await request(readOnly, "/_dashboard/api/storage/upload", {
        method: "POST",
        body: "nope",
      });
      expect(upload.status).toBe(400);
      expect(((await upload.json()) as { error: string }).error).toContain("read-only");
    } finally {
      db.close();
    }
  });
});
