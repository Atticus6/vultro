import { describe, expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { defineSchema, defineTable } from "convex/server";
import { ConvexError, v } from "convex/values";
import { createHttpApi } from "../src/http.ts";
import { decodeU64 } from "../src/sync-protocol.ts";
import { internalQuery, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  messages: defineTable({ body: v.string() }).index("by_body", ["body"]),
});

const modules = {
  messages: {
    send: mutation({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) =>
        ctx.db.insert("messages", { body: args.body }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("messages").order("desc").take(50),
    }),
    secret: internalQuery({
      args: {},
      handler: async (ctx: any) => ctx.db.query("messages").collect(),
    }),
    explode: mutation({
      args: {},
      handler: async () => {
        throw new ConvexError({ code: "NOPE", detail: "structured error" });
      },
    }),
  },
};

function setup() {
  const context = createTestRuntime({ schema, modules });
  return { ...context, api: createHttpApi(context.runtime) };
}

function post(api: (request: Request) => Promise<Response>, path: string, body: unknown) {
  return api(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("Convex HTTP API", () => {
  test("query / mutation 的响应格式与 Convex 一致", async () => {
    const { api, db } = setup();
    const mutationResponse = await post(api, "/api/mutation", {
      path: "messages:send",
      format: "convex_encoded_json",
      args: [{ body: "hello" }],
    });
    expect(mutationResponse.status).toBe(200);
    const mutationBody = (await mutationResponse.json()) as any;
    expect(mutationBody.status).toBe("success");
    expect(typeof mutationBody.value).toBe("string");

    const queryResponse = await post(api, "/api/query", {
      path: "messages:list",
      format: "convex_encoded_json",
      args: [{}],
    });
    const queryBody = (await queryResponse.json()) as any;
    expect(queryBody.status).toBe("success");
    expect(queryBody.value).toHaveLength(1);
    expect(queryBody.value[0].body).toBe("hello");
    db.close();
  });

  test("用户函数错误返回 560 + Convex error 格式", async () => {
    const { api, db } = setup();
    const response = await post(api, "/api/mutation", {
      path: "messages:send",
      args: [{ body: 123 }],
    });
    expect(response.status).toBe(560);
    const body = (await response.json()) as any;
    expect(body.status).toBe("error");
    expect(body.errorMessage).toContain("expected string");
    db.close();
  });

  test("ConvexError 的结构化 errorData 会透传", async () => {
    const { api, db } = setup();
    const response = await post(api, "/api/mutation", {
      path: "messages:explode",
      args: [{}],
    });
    expect(response.status).toBe(560);
    const body = (await response.json()) as any;
    expect(body.status).toBe("error");
    expect(body.errorData).toEqual({ code: "NOPE", detail: "structured error" });
    db.close();
  });

  test("internal 函数不能通过公开 HTTP API 调用", async () => {
    const { api, db } = setup();
    const response = await post(api, "/api/query", {
      path: "messages:secret",
      args: [{}],
    });
    expect(response.status).toBe(560);
    expect(((await response.json()) as any).errorMessage).toContain("internal");
    db.close();
  });

  test("/api/query_ts 返回 Convex u64 时间戳", async () => {
    const { api, db } = setup();
    await post(api, "/api/mutation", {
      path: "messages:send",
      args: [{ body: "x" }],
    });
    const response = await api(new Request("http://localhost/api/query_ts"));
    const body = (await response.json()) as { ts: string };
    expect(decodeU64(body.ts)).toBeGreaterThan(0);
    db.close();
  });

  test("内部批量 query 返回已编码的结果", async () => {
    const { api, db } = setup();
    const response = await post(api, "/internal/query-batch", {
      queries: [
        { id: 1, path: "messages:list", args: [{}] },
        { id: 2, path: "messages:missing", args: [{}] },
      ],
    });
    const body = (await response.json()) as any;
    expect(body.results).toHaveLength(2);
    expect(body.results[0]).toMatchObject({ id: 1, ok: true });
    expect(body.results[1]).toMatchObject({ id: 2, ok: false });
    expect(Array.isArray(body.results[0].value)).toBe(true);
    db.close();
  });

  test("同步层批量 query 也会拒绝 internal 函数", async () => {
    const { api, db } = setup();
    const response = await post(api, "/internal/query-batch", {
      queries: [{ id: 7, path: "messages:secret", args: [{}] }],
    });
    const body = (await response.json()) as any;
    expect(body.results[0]).toMatchObject({ id: 7, ok: false });
    expect(body.results[0].errorMessage).toContain("internal");
    db.close();
  });

  test("官方 /api/run_test_function 执行任意只读 query", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    const api = createHttpApi(runtime, { adminToken: "test-key" });
    try {
      await runtime.runMutation("messages:send", { body: "alpha" });
      const response = await post(api, "/api/run_test_function", {
        adminKey: "test-key",
        bundle: {
          path: "testQuery.js",
          source: `import { query, internalQuery } from "convex:/_system/repl/wrappers.js";
export default query({
  handler: async (ctx) => {
    const rows = await ctx.db.query("messages").collect();
    return rows.map((row) => row.body.toUpperCase());
  },
});`,
        },
        args: {},
        format: "convex_encoded_json",
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as any;
      expect(body).toMatchObject({
        status: "success",
        value: ["ALPHA"],
        logLines: [],
      });
    } finally {
      db.close();
    }
  });

  test("function_concurrency 返回真实的 running / queued 序列", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    const api = createHttpApi(runtime, { adminToken: "test-key" });
    try {
      await runtime.runMutation("messages:send", { body: "alpha" });
      const now = Date.now();
      const window = {
        start: {
          secs_since_epoch: Math.floor((now - 60 * 60 * 1000) / 1000),
          nanos_since_epoch: 0,
        },
        end: { secs_since_epoch: Math.floor(now / 1000), nanos_since_epoch: 0 },
        num_buckets: 60,
      };
      const response = await api(
        new Request(
          `http://localhost/api/app_metrics/function_concurrency?window=${encodeURIComponent(
            JSON.stringify(window),
          )}`,
          { headers: { Authorization: "Convex test-key" } },
        ),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown[]>;
      expect(body["outstanding_functions:isolate:Mutation:running"]).toBeDefined();
      expect(body["outstanding_functions:isolate:Mutation:queued"]).toBeDefined();
    } finally {
      db.close();
    }
  });

  test("官方 ConvexHttpClient 可直接调用（无需任何适配代码）", async () => {
    const { api, db } = setup();
    const customFetch = ((input: any, init?: any) =>
      api(new Request(input, init))) as unknown as typeof fetch;
    const client = new ConvexHttpClient("http://localhost", {
      skipConvexDeploymentUrlCheck: true,
      fetch: customFetch,
    });

    const id = await client.mutation(
      "messages:send" as never,
      { body: "via convex client" } as never,
    );
    expect(typeof id).toBe("string");

    const list = (await client.query("messages:list" as never, {} as never)) as any[];
    expect(list).toHaveLength(1);
    expect(list[0].body).toBe("via convex client");

    await expect(
      client.mutation("messages:send" as never, { body: 42 } as never),
    ).rejects.toThrow(/expected string/);
    db.close();
  });
});
