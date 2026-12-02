import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunRuntime, type BunRuntime } from "../src/index.ts";

/**
 * Bun 运行时的集成测试。
 *
 * 这些测试跑真实的 `Bun.SQL` + SQLite 文件（不是内存 mock），因此能覆盖
 * 「同步接口 + 异步持久化」这条路径里最容易出错的环节：提交落盘、进程内
 * 重新装配后的数据恢复、以及 Convex HTTP API 的完整请求/响应格式。
 */

const schema = defineSchema({
  notes: defineTable({ text: v.string() }).index("by_text", ["text"]),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** 建一个临时目录 + 运行时；返回路径便于测试重开同一个数据库。 */
async function setup(): Promise<{ runtime: BunRuntime; file: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "vultro-bun-"));
  const file = join(dir, "data.sqlite");
  const runtime = await createBunRuntime({
    schema,
    modules,
    // 传目录：数据库会落在 `<dir>/data.sqlite`。
    dataDir: dir,
  });
  cleanups.push(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, file, dir };
}

/** 用 Convex HTTP 协议调用 mutation。 */
async function callMutation(
  runtime: BunRuntime,
  path: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await runtime.handle(
    new Request("http://localhost/api/mutation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
    }),
  );
  const body = (await response.json()) as { status: string; value?: unknown };
  expect(body.status).toBe("success");
  return body.value;
}

describe("Bun 运行时", () => {
  test("mutation 写入后能通过 query 读回", async () => {
    const { runtime } = await setup();
    await callMutation(runtime, "notes:add", { text: "hello" });

    const response = await runtime.handle(
      new Request("http://localhost/api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "notes:list",
          args: [{}],
          format: "convex_encoded_json",
        }),
      }),
    );
    const body = (await response.json()) as {
      status: string;
      value?: Array<{ text: string }>;
    };
    expect(body.status).toBe("success");
    expect(body.value).toHaveLength(1);
    expect(body.value?.[0]?.text).toBe("hello");
  });

  test("数据真实落盘：关闭后重新打开同一个 SQLite 文件仍能读到", async () => {
    const { runtime, file, dir } = await setup();
    await callMutation(runtime, "notes:add", { text: "persisted" });
    await runtime.close();

    // 用同一个文件重新装配一个运行时，模拟进程重启。
    const reopened = await createBunRuntime({ schema, modules, dataDir: dir });
    cleanups.push(async () => {
      await reopened.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const response = await reopened.handle(
      new Request("http://localhost/api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "notes:list",
          args: [{}],
          format: "convex_encoded_json",
        }),
      }),
    );
    const body = (await response.json()) as {
      status: string;
      value?: Array<{ text: string }>;
    };
    expect(body.status).toBe("success");
    expect(body.value?.map((doc) => doc.text)).toEqual(["persisted"]);
  });

  test("未知路径返回 404，/health 可用", async () => {
    const { runtime } = await setup();
    const health = await runtime.handle(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    const missing = await runtime.handle(
      new Request("http://localhost/api/does-not-exist", { method: "POST" }),
    );
    expect(missing.status).toBe(404);
  });

  test("双斜杠路径被规范化（官方 dashboard 的拼接习惯）", async () => {
    const { runtime } = await setup();
    // 直接测 http API 层的规范化：`//health` 应等价于 `/health`。
    const response = await runtime.handle(new Request("http://localhost//health"));
    expect(response.status).toBe(200);
  });
});
