import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { DashboardService, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
    clear: mutation({
      args: {},
      handler: async (ctx: any) => {
        for (const note of await ctx.db.query("notes").collect()) {
          await ctx.db.delete(note._id);
        }
      },
    }),
  },
};

function setup() {
  const context = createTestRuntime({ schema, modules });
  const dashboard = new DashboardService(context.runtime);
  return { ...context, dashboard };
}

describe("Deployment snapshot / restore", () => {
  test("保留原始 ID / _creationTime，恢复后完全回到快照状态", async () => {
    const { runtime, db } = setup();
    try {
      const id = (await runtime.runMutation("notes:add", { text: "one" })).result as string;
      const before = await runtime.runPublicQuery("notes:list", {});
      const original = (before.result as Array<{ _id: string; _creationTime: number }>)[0]!;

      const snapshot = await runtime.snapshots.create("baseline");
      expect(snapshot.documentCount).toBe(1);
      expect(snapshot.fileCount).toBe(0);

      await runtime.runMutation("notes:add", { text: "two" });
      await runtime.runMutation("notes:clear", {});
      expect((await runtime.runPublicQuery("notes:list", {})).result).toEqual([]);

      const result = await runtime.snapshots.restore(snapshot.id);
      expect(result).toMatchObject({ tables: 1, documents: 1 });

      const after = await runtime.runPublicQuery("notes:list", {});
      expect(after.result).toEqual([
        expect.objectContaining({
          _id: id,
          _creationTime: original._creationTime,
          text: "one",
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test("schema 校验失败会回滚，不会留下半恢复状态", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation("notes:add", { text: "keep me" });
      const snapshot = await runtime.snapshots.export("broken");
      const table = snapshot.app.tables.find((entry) => entry.name === "notes")!;
      const first = table.docs[0] as { _id: string; _creationTime: number };
      // 故意去掉必填的 text 字段。
      table.docs = [{ _id: first._id, _creationTime: first._creationTime }];

      await expect(runtime.snapshots.restore(snapshot)).rejects.toThrow("text");
      const notes = await runtime.runPublicQuery("notes:list", {});
      expect(notes.result).toEqual([expect.objectContaining({ text: "keep me" })]);
    } finally {
      db.close();
    }
  });

  test("文件存储也会进入快照并恢复", async () => {
    const { runtime, db } = setup();
    try {
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("snapshot file"),
        { contentType: "text/plain" },
      );
      const snapshot = await runtime.snapshots.create("with file");
      expect(snapshot.fileCount).toBe(1);

      await runtime.storage.delete(storageId);
      expect(await runtime.storage.get(storageId)).toBeNull();

      await runtime.snapshots.restore(snapshot.id);
      expect(new TextDecoder().decode((await runtime.storage.get(storageId))!)).toBe(
        "snapshot file",
      );
    } finally {
      db.close();
    }
  });

  test("快照列表 / 上传 / 删除", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation("notes:add", { text: "uploaded" });
      const first = await runtime.snapshots.create("first");
      expect(runtime.snapshots.list()).toHaveLength(1);

      const raw = runtime.snapshots.raw(first.id)!;
      expect(JSON.parse(raw)).toMatchObject({ format: "vultro-snapshot" });

      await runtime.runMutation("notes:clear", {});
      const result = await runtime.snapshots.restore(raw);
      expect(result.documents).toBe(1);
      expect((await runtime.runPublicQuery("notes:list", {})).result).toEqual([
        expect.objectContaining({ text: "uploaded" }),
      ]);

      expect(runtime.snapshots.remove(first.id)).toBe(true);
      expect(runtime.snapshots.list()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("dashboard snapshot API", async () => {
    const { runtime, dashboard, db } = setup();
    try {
      await runtime.runMutation("notes:add", { text: "api snapshot" });
      const created = await dashboard.handle(
        new Request("http://localhost/_dashboard/api/snapshots", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: "api" }),
        }),
      );
      const createdBody = (await created.json()) as { snapshot: { id: string } };

      const list = await dashboard.handle(
        new Request("http://localhost/_dashboard/api/snapshots"),
      );
      expect(await list.json()).toMatchObject({ ok: true, snapshots: [{ label: "api" }] });

      const download = await dashboard.handle(
        new Request(`http://localhost/_dashboard/api/snapshots/${createdBody.snapshot.id}`),
      );
      expect(download.headers.get("content-disposition")).toContain("vultro-snapshot");

      await runtime.runMutation("notes:clear", {});
      const restore = await dashboard.handle(
        new Request(
          `http://localhost/_dashboard/api/snapshots/${createdBody.snapshot.id}/restore`,
          { method: "POST" },
        ),
      );
      expect(await restore.json()).toMatchObject({ ok: true, result: { documents: 1 } });
      expect((await runtime.runPublicQuery("notes:list", {})).result).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
