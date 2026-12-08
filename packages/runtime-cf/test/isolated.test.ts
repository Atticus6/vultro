import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { action, mutation, query } from "@vultro/core";
import { createIsolatedUdfExecutor } from "@vultro/runtime-cf";
import { readSchema } from "@vultro/core";
import type { Doc, PendingWrite } from "@vultro/core";

const rawSchema = defineSchema({
  docs: defineTable({ text: v.string() }),
});
const schema = readSchema(rawSchema);

let executions = 0;
const modules = {
  docs: {
    list: query({
      args: {},
      handler: async (ctx: any) => {
        executions += 1;
        return ctx.db.query("docs").collect();
      },
    }),
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => {
        executions += 1;
        return ctx.db.insert("docs", args);
      },
    }),
    storeBlob: mutation({
      args: {},
      handler: async (ctx: any) => ctx.storage.store(new Blob(["isolated storage"])),
    }),
    readBlob: query({
      args: { id: v.string() },
      handler: async (ctx: any, args: { id: string }) => {
        const blob = await ctx.storage.get(args.id);
        return blob ? await blob.text() : null;
      },
    }),
    schedule: mutation({
      args: {},
      handler: async (ctx: any) =>
        ctx.scheduler.runAfter(1000, "docs:add", { text: "scheduled" }),
    }),
    ping: action({
      args: {},
      handler: async () => {
        executions += 1;
        return "pong";
      },
    }),
  },
};

function createFakeService() {
  const docs = new Map<string, Doc>();
  const storage = new Map<string, Uint8Array>();
  const jobs: Array<{ id: string; runAt: number; path: string; kind: string }> = [];
  let nextStorage = 1;
  return {
    docs,
    storage,
    jobs,
    async storageStore(data: string) {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
      }
      const id = `storage-${nextStorage++}`;
      storage.set(id, bytes);
      return id;
    },
    async storageGet(id: string) {
      const bytes = storage.get(id);
      if (!bytes) return null;
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    },
    async storageGetMetadata(id: string) {
      return storage.has(id) ? { size: storage.get(id)!.length } : null;
    },
    async storageGetUrl(id: string) {
      return storage.has(id) ? `https://files.example/${id}` : null;
    },
    async storageDelete(id: string) {
      storage.delete(id);
    },
    async storageGenerateUploadUrl() {
      return "https://upload.example";
    },
    async schedulerRunAt(
      runAt: number,
      path: string,
      _args: string,
      kind: "mutation" | "action",
      id?: string,
    ) {
      // The isolated runtime passes the locally generated job id along so the mutation
      // return value matches the id that is finally persisted.
      const jobId = id ?? `job-${jobs.length + 1}`;
      jobs.push({ id: jobId, runAt, path, kind });
      return jobId;
    },
    async schedulerCancel(id: string) {
      const index = jobs.findIndex((job) => job.id === id);
      if (index >= 0) jobs.splice(index, 1);
    },
    async storeGet(_table: string, id: string) {
      return docs.get(id) ?? null;
    },
    async storeScan() {
      return [...docs.values()];
    },
    async storeCommit(writes: PendingWrite[], timestamp: number) {
      for (const write of writes) {
        if (write.kind === "delete") docs.delete(write.id);
        else docs.set(write.id, write.doc);
      }
      return { version: timestamp };
    },
    async storeSearch() {
      return null;
    },
    async storeVector() {
      return null;
    },
  };
}

describe("isolated UDF executor", () => {
  test("query / mutation / action run in the isolated executor and read/write through the data service", async () => {
    executions = 0;
    const service = createFakeService();
    const Executor = createIsolatedUdfExecutor({ schema, modules });
    const executor = new Executor({}, { DATA_SERVICE: service } as any);

    const empty = await executor.query("docs:list", "{}");
    expect(empty).toMatchObject({ status: "success", value: [] });
    expect(executions).toBe(1);

    const added = (await executor.mutation(
      "docs:add",
      JSON.stringify({ text: "hello isolated" }),
    )) as { status: string; value: string };
    expect(added.status).toBe("success");
    expect(typeof added.value).toBe("string");
    expect(service.docs.size).toBe(1);

    const list = (await executor.query("docs:list", "{}")) as {
      value: Array<{ text: string }>;
    };
    expect(list.value).toHaveLength(1);
    expect(list.value[0]!.text).toBe("hello isolated");

    const pong = await executor.action("docs:ping", "{}");
    expect(pong).toMatchObject({ status: "success", value: "pong" });
    expect(executions).toBe(4);

    const storageId = (await executor.mutation("docs:storeBlob", "{}")) as {
      value: string;
    };
    expect(service.storage.has(storageId.value)).toBe(true);
    const blob = await executor.query(
      "docs:readBlob",
      JSON.stringify({ id: storageId.value }),
    );
    expect(blob).toMatchObject({ value: "isolated storage" });

    const jobId = (await executor.mutation("docs:schedule", "{}")) as {
      value: string;
    };
    expect(service.jobs).toHaveLength(1);
    expect(service.jobs[0]).toMatchObject({
      id: jobId.value,
      path: "docs:add",
      kind: "mutation",
    });
  });

  test("throws a clear error when DATA_SERVICE is missing", async () => {
    const Executor = createIsolatedUdfExecutor({ schema, modules });
    const executor = new Executor({}, {} as any);
    await expect(executor.query("docs:list", "{}")).rejects.toThrow(/DATA_SERVICE/);
  });
});
