import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc, Id } from "../convex/_generated/dataModel";
import * as files from "../convex/files";
import schema from "../convex/schema";

/**
 * 文件管理业务函数测试。
 *
 * `ctx.storage` 在 `@vultro/test` 的内存后端里同样可用（它和文档存储共用
 * 一个 `bun:sqlite` 实例），所以这里能跑完整的上传 → 登记 → 替换 → 删除
 * 流程，不需要真的起 server。
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "files.ts": files,
      "schema.ts": schema,
    },
  });
}

/**
 * 直接写入一份文件字节，返回 storageId。
 *
 * 生产流程是「mutation 拿上传地址 → HTTP POST 上传 → 再调 mutation 登记」，
 * 中间那步走的是 `/_storage/upload` 路由。测试里没有 HTTP 层，用
 * `t.run` 直接调 `ctx.storage.store` 等价地造出 storageId。
 */
async function storeBytes(
  t: ReturnType<typeof createBackend>,
  content: string,
  contentType = "text/plain",
): Promise<string> {
  return t.run((ctx: any) =>
    ctx.storage.store(new Blob([content], { type: contentType })),
  );
}

describe("files 业务函数", () => {
  test("上传 → 登记 → 列表 → 读取完整流程", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "hello file");
      expect(storageId.length).toBeGreaterThan(0);

      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "  示例文件  ",
        description: "  说明文字  ",
      });

      const list = await t.query<(Doc<"files"> & { url: string | null })[]>("files:list");
      expect(list).toHaveLength(1);
      const file = list[0]!;
      expect(file._id).toBe(id);
      // 标题和描述都要 trim。
      expect(file.title).toBe("示例文件");
      expect(file.description).toBe("说明文字");
      // size / contentType 来自存储层，不是客户端上报。
      expect(file.size).toBe(10);
      // Blob 的 type 会被规范化成 `text/plain;charset=utf-8`，这里只校验前缀。
      expect(file.contentType).toStartWith("text/plain");
      // 列表要带上可直接使用的下载地址。
      expect(file.url).toBe(`/_storage/file/${storageId}`);

      const single = await t.query<{ title: string; url: string | null } | null>(
        "files:get",
        { id },
      );
      expect(single?.title).toBe("示例文件");
      expect(single?.url).toBe(`/_storage/file/${storageId}`);
    } finally {
      await t.close();
    }
  });

  test("saveFile 拒绝空标题、超长标题、不存在的 storageId", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");

      await expect(
        t.mutation("files:saveFile", { storageId, title: "   " }),
      ).rejects.toThrow(/不能为空/);
      await expect(
        t.mutation("files:saveFile", { storageId, title: "a".repeat(201) }),
      ).rejects.toThrow(/200/);
      await expect(
        t.mutation("files:saveFile", {
          storageId,
          title: "ok",
          description: "d".repeat(2001),
        }),
      ).rejects.toThrow(/2000/);
      await expect(
        t.mutation("files:saveFile", { storageId: "does-not-exist", title: "ok" }),
      ).rejects.toThrow(/不存在/);

      expect(await t.query("files:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("saveFile 不传描述时不写入 description 字段", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "无描述",
      });
      const file = await t.query<Doc<"files"> | null>("files:get", { id });
      // 关键：是「字段不存在」而不是「空字符串」。
      expect("description" in (file ?? {})).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("rename 修改标题与描述，清空描述会删除字段", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "旧标题",
        description: "旧描述",
      });

      await t.mutation("files:rename", {
        id,
        title: "  新标题  ",
        description: "新描述",
      });
      let file = await t.query<Doc<"files">>("files:get", { id });
      expect(file?.title).toBe("新标题");
      expect(file?.description).toBe("新描述");

      // 不传描述 → 字段被删除（不是空字符串）。
      await t.mutation("files:rename", { id, title: "只剩标题" });
      file = await t.query<Doc<"files">>("files:get", { id });
      expect(file?.title).toBe("只剩标题");
      expect("description" in (file ?? {})).toBe(false);

      // 校验同样生效。
      await expect(t.mutation("files:rename", { id, title: "  " })).rejects.toThrow(
        /不能为空/,
      );
    } finally {
      await t.close();
    }
  });

  test("rename / remove 对不存在的 ID 报错", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "临时",
      });
      // 先删掉，再用同一个 ID 操作。
      await t.mutation("files:remove", { id });

      await expect(t.mutation("files:rename", { id, title: "x" })).rejects.toThrow(
        /不存在/,
      );
      await expect(t.mutation("files:remove", { id })).rejects.toThrow(/不存在/);
    } finally {
      await t.close();
    }
  });

  test("replaceFile 换内容并删除旧字节", async () => {
    const t = createBackend();
    try {
      const oldStorageId = await storeBytes(t, "old content");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId: oldStorageId,
        title: "要替换的文件",
      });

      const newStorageId = await storeBytes(t, "new content!", "application/json");
      await t.mutation("files:replaceFile", { id, storageId: newStorageId });

      const file = await t.query<Doc<"files"> & { url: string | null }>("files:get", {
        id,
      });
      expect(file?.storageId).toBe(newStorageId);
      expect(file?.size).toBe("new content!".length);
      expect(file?.contentType).toStartWith("application/json");
      expect(file?.url).toBe(`/_storage/file/${newStorageId}`);

      // 旧字节应该已经被删掉，否则长期使用会积累孤儿文件。
      const oldMetadata = await t.run((ctx: any) =>
        ctx.storage.getMetadata(oldStorageId),
      );
      expect(oldMetadata).toBeNull();
      // 新字节还在。
      const newMetadata = await t.run((ctx: any) =>
        ctx.storage.getMetadata(newStorageId),
      );
      expect(newMetadata).not.toBeNull();
    } finally {
      await t.close();
    }
  });

  test("replaceFile 拒绝不存在的文件、不存在的字节、相同内容", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "文件",
      });
      const otherStorageId = await storeBytes(t, "y");

      await expect(
        t.mutation("files:replaceFile", { id, storageId: "missing" }),
      ).rejects.toThrow(/不存在/);
      // 换成同一个 storageId 是无意义的操作，明确拒绝。
      await expect(t.mutation("files:replaceFile", { id, storageId })).rejects.toThrow(
        /相同/,
      );

      await t.mutation("files:remove", { id });
      await expect(
        t.mutation("files:replaceFile", { id, storageId: otherStorageId }),
      ).rejects.toThrow(/不存在/);
    } finally {
      await t.close();
    }
  });

  test("remove 同时删除文档与存储字节", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "to be removed");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "待删除",
      });

      await t.mutation("files:remove", { id });

      expect(await t.query("files:list")).toHaveLength(0);
      expect(await t.query("files:get", { id })).toBeNull();
      const metadata = await t.run((ctx: any) => ctx.storage.getMetadata(storageId));
      expect(metadata).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("clear 清空全部文件并返回数量", async () => {
    const t = createBackend();
    try {
      const ids: string[] = [];
      for (const title of ["a", "b", "c"]) {
        const storageId = await storeBytes(t, title);
        ids.push(storageId);
        await t.mutation("files:saveFile", { storageId, title });
      }
      expect(await t.query("files:list")).toHaveLength(3);

      const removed = await t.mutation<number>("files:clear");
      expect(removed).toBe(3);
      expect(await t.query("files:list")).toHaveLength(0);

      // 所有字节都应该被清掉。
      for (const storageId of ids) {
        const metadata = await t.run((ctx: any) => ctx.storage.getMetadata(storageId));
        expect(metadata).toBeNull();
      }

      // 空表上再清一次返回 0。
      expect(await t.mutation<number>("files:clear")).toBe(0);
    } finally {
      await t.close();
    }
  });

  test("generateUploadUrl 返回带 token 的一次性地址", async () => {
    const t = createBackend();
    try {
      const url = await t.mutation<string>("files:generateUploadUrl");
      expect(url).toStartWith("/_storage/upload?token=");
      // token 每次不同，避免复用。
      const second = await t.mutation<string>("files:generateUploadUrl");
      expect(second).not.toBe(url);
    } finally {
      await t.close();
    }
  });

  /**
   * 回归：同一个 storageId 不能被两条记录引用。
   *
   * `ctx.storage` 的字节没有引用计数，共用 storageId 时删除任意一条都会
   * 把字节删掉，另一条变成「元数据还在、内容读不到」的坏数据。
   */
  test("saveFile / replaceFile 拒绝已被引用的 storageId", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "shared");
      await t.mutation("files:saveFile", { storageId, title: "A" });

      // 同一个 storageId 再登记一次必须被拒绝。
      await expect(
        t.mutation("files:saveFile", { storageId, title: "B" }),
      ).rejects.toThrow(/已经属于另一条记录/);

      // replaceFile 也不能把「别人正在用的内容」抢过来。
      const otherId = await t.mutation<Id<"files">>("files:saveFile", {
        storageId: await storeBytes(t, "other"),
        title: "C",
      });
      await expect(
        t.mutation("files:replaceFile", { id: otherId, storageId }),
      ).rejects.toThrow(/已经属于另一条记录/);

      expect(await t.query("files:list")).toHaveLength(2);
    } finally {
      await t.close();
    }
  });

  /**
   * 回归：文件超过一页时也要能取到全部。
   *
   * 之前的实现是 `take(200)`，第 201 个之后的文件彻底不可达。改成分页后
   * 通过 `continueCursor` 可以一直翻到底。
   */
  test("paginated 能翻到所有文件", async () => {
    const t = createBackend();
    try {
      // 造 5 条，每页 2 条。
      for (const title of ["a", "b", "c", "d", "e"]) {
        const storageId = await storeBytes(t, title);
        await t.mutation("files:saveFile", { storageId, title });
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      // 单独声明分页结果类型，而不要把对象字面量直接写进泛型参数：
      // Bun 的类型检查器在「内联泛型 + 循环里被 cursor 反向引用」的组合下
      // 会报 TS7022（result 隐式 any），抽成命名类型即可正确推导。
      type FilesPage = {
        page: Array<{ title: string }>;
        isDone: boolean;
        continueCursor: string;
      };
      for (let guard = 0; guard < 10; guard += 1) {
        const result: FilesPage = await t.query<FilesPage>("files:paginated", {
          paginationOpts: { cursor, numItems: 2 },
        });
        seen.push(...result.page.map((f) => f.title));
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      // 5 条都要能取到，且不重复。
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    } finally {
      await t.close();
    }
  });

  test("paginated 的每页带下载地址", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      await t.mutation("files:saveFile", { storageId, title: "带 url" });
      const result = await t.query<{
        page: Array<{ url: string | null }>;
      }>("files:paginated", { paginationOpts: { cursor: null, numItems: 10 } });
      expect(result.page[0]!.url).toBe(`/_storage/file/${storageId}`);
    } finally {
      await t.close();
    }
  });

  test("参数校验：错误 ID 会被拒绝", async () => {
    const t = createBackend();
    try {
      await expect(t.mutation("files:remove", { id: "not-a-convex-id" })).rejects.toThrow(
        /invalid document ID/i,
      );
    } finally {
      await t.close();
    }
  });
});
