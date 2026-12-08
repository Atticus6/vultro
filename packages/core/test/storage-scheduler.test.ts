import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { action, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string(), storageId: v.optional(v.string()) }),
  effects: defineTable({ label: v.string() }),
});

const modules = {
  notes: {
    /** Saves a file inside a mutation and writes the storageId into the document. */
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
    /** Tries to write storage inside a query, which must be rejected. */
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
  return context;
}

describe("ctx.storage", () => {
  test("a mutation saves a file and a query reads its metadata and URL", async () => {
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

  test("with a route prefix configured, relative storage URLs carry it too", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules, prefix: "/v1" });
    try {
      const saved = await runtime.runMutation("notes:save", {
        text: "prefixed",
        content: "hello prefix",
      });
      const storageId = (saved.result as { storageId: string }).storageId;

      // Without a deploymentUrl it has to return a relative address plus the prefix,
      // otherwise the browser requests `/_storage/upload` and the Worker's prefix
      // routing answers 404.
      expect(runtime.storage.getUrl(storageId)).toBe(`/v1/_storage/file/${storageId}`);
      expect(runtime.storage.generateUploadUrl()).toStartWith(
        "/v1/_storage/upload?token=",
      );
    } finally {
      db.close();
    }
  });

  test("an upload URL is single-use and returns a storageId", async () => {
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

      // The token can only be used once.
      const reused = await runtime.storage.handleUpload(
        new Request("http://localhost/_storage/upload", { method: "POST", body: "x" }),
        token,
      );
      expect(reused.status).toBe(401);
    } finally {
      db.close();
    }
  });

  test("a query cannot write storage, and the URL becomes null after delete", async () => {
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
  test("runAfter persists on commit and runs the mutation when due", async () => {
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
      expect(after.result).toEqual([expect.objectContaining({ label: "later" })]);
      expect(runtime.scheduler.get(jobId)?.state).toBe("success");
    } finally {
      db.close();
    }
  });

  test("cancel prevents the job from running", async () => {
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

  test("an action can schedule immediately, and a failing job records an error", async () => {
    const { runtime, db } = setup();
    try {
      const jobId = (
        await runtime.runAction("notes:actionSchedule", {
          text: "from action",
        })
      ).result as string;
      expect(runtime.scheduler.get(jobId)?.state).toBe("pending");

      await runtime.runDueScheduledJobs(Date.now() + 1_000);
      const effects = await runtime.runPublicQuery("notes:listEffects", {});
      expect(effects.result).toEqual([expect.objectContaining({ label: "from action" })]);

      const failing = await runtime.runMutation("notes:apply", { text: "noop" });
      // Insert a job that will fail directly to verify the error state is kept.
      const errorJob = runtime.scheduler.create(
        "notes:explode",
        {},
        Date.now(),
        "mutation",
      );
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

  test("a query cannot use the scheduler", async () => {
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
      // Verify the query ctx restriction through a new runtime so the existing schema
      // stays untouched.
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
