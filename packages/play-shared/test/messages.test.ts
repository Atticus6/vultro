import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc } from "../convex/_generated/dataModel";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

/**
 * messages 业务函数与 schema 描述测试。
 *
 * 这里验证两件事：
 * - `@vultro/core` 导出的 `v` 支持 `.meta({ title, description })`，
 *   字段标题与描述会进入 `getSchemas` 输出（dashboard Schema 页读取）；
 * - 包装后的 validator 仍是官方 validator，消息读写不受影响。
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "messages.ts": messages,
      "schema.ts": schema,
    },
  });
}

describe("messages 业务函数", () => {
  test("send / list 基础路径", async () => {
    const t = createBackend();
    try {
      await t.mutation("messages:send", { body: "hello" });
      const list = await t.query<Doc<"messages">[]>("messages:list");
      expect(list).toHaveLength(1);
      expect(list[0]?.body).toBe("hello");
    } finally {
      await t.close();
    }
  });

  test("schema 字段描述会出现在 getSchemas 输出中", async () => {
    const t = createBackend();
    try {
      const schemas = await t.runtime.runQuery(
        "_system/frontend/getSchemas:default",
        {},
        { allowSystem: true },
      );
      const active = JSON.parse((schemas.result as { active: string }).active) as {
        tables: Array<{
          tableName: string;
          documentType: {
            value: Record<string, { title?: string; description?: string }>;
          };
        }>;
      };
      const messagesTable = active.tables.find((table) => table.tableName === "messages");
      expect(messagesTable?.documentType.value.body?.title).toBe("消息体");
      expect(messagesTable?.documentType.value.body?.description).toContain(
        "全文搜索索引",
      );
      expect(messagesTable?.documentType.value.author?.title).toBe("发送者");
      expect(messagesTable?.documentType.value.author?.description).toContain(
        "发送者名称",
      );
    } finally {
      await t.close();
    }
  });
});
