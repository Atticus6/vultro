/**
 * 引擎层测试：事务、查询构建器、action、文件存储。
 */

import { describe, expect, test } from "bun:test";

import { ConvexError } from "convex/values";

import { mutation, query } from "../src/functions.ts";
import { createTestEngine } from "./helpers.ts";

describe("engine", () => {
  test("onCommit 只通知成功提交，取消后不再触发", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const versions: number[] = [];
      const unsubscribe = engine.onCommit((version) => {
        versions.push(version);
      });

      // 回滚的事务不能通知订阅者。
      await expect(
        engine.runMutation("messages:failAfterInsert", {}),
      ).rejects.toThrow("boom");
      expect(versions).toEqual([]);

      const committed = await engine.runMutation("messages:send", {
        room: "commit",
        author: "a",
        body: "first",
      });
      expect(versions).toEqual([committed.version]);

      unsubscribe();
      await engine.runMutation("messages:send", {
        room: "commit",
        author: "a",
        body: "second",
      });
      expect(versions).toEqual([committed.version]);
    } finally {
      close();
    }
  });

  test("mutation 写入后 query 能读到，版本递增", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const before = engine.version;
      const id = await engine.runMutation("messages:send", {
        room: "general",
        author: "alice",
        body: "hello",
      });
      expect(typeof id.value).toBe("string");
      expect(engine.version).toBeGreaterThan(before);

      const list = (await engine.runQuery("messages:list", {
        room: "general",
      })) as Array<{ body: string; room: string; _id: string }>;
      expect(list).toHaveLength(1);
      expect(list[0]?.body).toBe("hello");
      expect(list[0]?.room).toBe("general");
    } finally {
      close();
    }
  });

  test("索引顺序校验：按字段顺序等值匹配", async () => {
    const { engine, close } = await createTestEngine();
    try {
      await engine.runMutation("messages:send", {
        room: "r1",
        author: "a",
        body: "first",
      });
      await engine.runMutation("messages:send", {
        room: "r1",
        author: "b",
        body: "second",
      });

      // 正确用法：by_room_at 依次匹配 room、at。
      const list = await engine.runQuery("messages:list", { room: "r1" });
      expect(Array.isArray(list)).toBe(true);
      expect((list as unknown[]).length).toBe(2);
    } finally {
      close();
    }
  });

  test("索引按 _creationTime 打破同字段值的平局", async () => {
    const { engine, close } = await createTestEngine();
    try {
      await engine.runMutation("messages:send", {
        room: "tie",
        author: "a",
        body: "older",
      });
      await new Promise((resolve) => setTimeout(resolve, 2));
      await engine.runMutation("messages:send", {
        room: "tie",
        author: "b",
        body: "newer",
      });

      const list = (await engine.runQuery("messages:list", {
        room: "tie",
      })) as Array<{ body: string }>;
      expect(list.map((entry) => entry.body)).toEqual(["newer", "older"]);
    } finally {
      close();
    }
  });

  test("db.insert 拒绝不符合 schema 的字段", async () => {
    const { engine, close } = await createTestEngine({
      modules: {
        bad: {
          count: query({
            args: {},
            handler: async (ctx: any) =>
              (await ctx.db.query("messages").collect()).length,
          }),
          insert: mutation({
            args: {},
            handler: (ctx: any) => {
              ctx.db.insert("messages", {
                room: 1,
                author: "a",
                body: "b",
                at: 0,
              });
            },
          }),
        },
      },
    });
    try {
      await expect(engine.runMutation("bad:insert", {})).rejects.toThrow(
        /schema/,
      );
      expect(await engine.runQuery("bad:count", {})).toBe(0);
    } finally {
      close();
    }
  });

  test("patch / delete / db.get", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const { value: id } = await engine.runMutation("messages:send", {
        room: "r",
        author: "a",
        body: "old",
      });
      await engine.runMutation("messages:rename", { id, body: "new" });
      const list = (await engine.runQuery("messages:list", {
        room: "r",
      })) as Array<{
        body: string;
      }>;
      expect(list[0]?.body).toBe("new");

      await engine.runMutation("messages:remove", { id });
      expect(await engine.runQuery("messages:count", {})).toBe(0);
    } finally {
      close();
    }
  });

  test("mutation 抛错时事务不落库", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const versionBefore = engine.version;
      await expect(
        engine.runMutation("messages:failAfterInsert", {}),
      ).rejects.toThrow("boom");
      expect(await engine.runQuery("messages:count", {})).toBe(0);
      expect(engine.version).toBe(versionBefore);
    } finally {
      close();
    }
  });

  test("action 可以通过 runQuery 调用内部查询", async () => {
    const { engine, close } = await createTestEngine();
    try {
      await engine.runMutation("messages:send", {
        room: "r",
        author: "a",
        body: "x",
      });
      const result = (await engine.runAction("messages:echo", {
        text: "hi",
      })) as {
        text: string;
        count: number;
      };
      expect(result).toEqual({ text: "hi", count: 1 });
    } finally {
      close();
    }
  });

  test("ConvexError 的 errorData 会被序列化", async () => {
    const { engine, close } = await createTestEngine();
    try {
      engine.registry.set("messages:fails", {
        path: "messages:fails",
        module: "messages",
        name: "fails",
        definition: {
          _isConvexFunction: true,
          kind: "query",
          internal: false,
          _type: "query",
          _visibility: "public",
          handler: () => {
            throw new ConvexError({ code: "nope" });
          },
        },
      });
      const { serializeError } = await import("../src/values.ts");
      try {
        await engine.runQuery("messages:fails", {});
        throw new Error("should have thrown");
      } catch (error) {
        const serialized = serializeError(error);
        // 非字符串 data 时，官方 ConvexError 的 message 就是 data 的 JSON。
        expect(serialized.errorMessage).toBe('{"code":"nope"}');
        expect(serialized.errorData).toBeDefined();
      }
    } finally {
      close();
    }
  });

  test("ctx.storage：生成上传 URL、写入、读取、删除", async () => {
    const { engine, kv, close } = await createTestEngine();
    try {
      engine.registry.set("storage:demo", {
        path: "storage:demo",
        module: "storage",
        name: "demo",
        definition: {
          _isConvexFunction: true,
          kind: "mutation",
          internal: false,
          _type: "mutation",
          _visibility: "public",
          handler: async (ctx: any) => {
            const url = await ctx.storage.generateUploadUrl();
            const id = await ctx.storage.store(
              new TextEncoder().encode("hello"),
              {
                contentType: "text/plain",
              },
            );
            const blob = await ctx.storage.get(id);
            const text = blob ? await blob.text() : null;
            const download = await ctx.storage.getUrl(id);
            return { url, id, text, download };
          },
        },
      });
      const { value: result } = (await engine.runMutation(
        "storage:demo",
        {},
      )) as {
        value: {
          url: string;
          id: string;
          text: string | null;
          download: string | null;
        };
      };
      expect(result.url).toContain("/_storage/upload?token=");
      expect(result.text).toBe("hello");
      expect(result.download).toContain("/_storage/file/");
      expect(kv.data.has(`storage/meta/${result.id}`)).toBe(true);
    } finally {
      close();
    }
  });
});
