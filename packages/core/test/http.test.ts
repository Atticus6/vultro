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
  test("query / mutation response shapes match Convex", async () => {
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

  test("a user function error returns 560 with the Convex error shape", async () => {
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

  test("ConvexError's structured errorData is passed through", async () => {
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

  test("internal functions cannot be called through the public HTTP API", async () => {
    const { api, db } = setup();
    const response = await post(api, "/api/query", {
      path: "messages:secret",
      args: [{}],
    });
    expect(response.status).toBe(560);
    expect(((await response.json()) as any).errorMessage).toContain("internal");
    db.close();
  });

  test("/api/query_ts returns a Convex u64 timestamp", async () => {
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

  test("the internal batched query returns encoded results", async () => {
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

  test("batched queries from the sync layer reject internal functions too", async () => {
    const { api, db } = setup();
    const response = await post(api, "/internal/query-batch", {
      queries: [{ id: 7, path: "messages:secret", args: [{}] }],
    });
    const body = (await response.json()) as any;
    expect(body.results[0]).toMatchObject({ id: 7, ok: false });
    expect(body.results[0].errorMessage).toContain("internal");
    db.close();
  });

  test("the official /api/run_test_function only executes prebuilt queries", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    const api = createHttpApi(runtime, { adminToken: "test-key" });
    try {
      await runtime.runMutation("messages:send", { body: "alpha" });
      const response = await post(api, "/api/run_test_function", {
        adminKey: "test-key",
        path: "messages:list",
        args: {},
        format: "convex_encoded_json",
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as any;
      expect(body).toMatchObject({
        status: "success",
        value: [{ body: "alpha" }],
        logLines: [],
      });

      // Arbitrary source is no longer executed, which avoids bringing back the
      // QuickJS sandbox.
      const rejected = await post(api, "/api/run_test_function", {
        adminKey: "test-key",
        bundle: { source: "return 1" },
        args: {},
      });
      expect(rejected.status).toBe(400);
      expect((await rejected.json()) as any).toMatchObject({
        status: "error",
        errorMessage: expect.stringContaining("source execution is disabled"),
      });
    } finally {
      db.close();
    }
  });

  test("function_concurrency returns real running / queued series", async () => {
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

  test("the official ConvexHttpClient calls directly, with no adapter code", async () => {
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

describe("Private Network Access", () => {
  /**
   * The hosted dashboard runs on a public origin (https://dashboard-embedded.vultro.app)
   * and connects to a developer's machine (http://localhost:8787). Chrome gates that
   * hop behind Private Network Access: the preflight must be answered with
   * `Access-Control-Allow-Private-Network: true`, and it may only be granted to
   * requests that already come from this machine.
   */
  const preflight = (local: boolean) => {
    const { api } = setup();
    return api(
      new Request("http://localhost/api/check_admin_key", {
        method: "OPTIONS",
        headers: {
          origin: "https://dashboard.example",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
          "access-control-request-private-network": "true",
        },
      }),
      local ? { local: true } : {},
    );
  };

  test("a local preflight opts into the private network", async () => {
    const response = await preflight(true);
    expect(response.headers.get("access-control-allow-private-network")).toBe("true");
    // The regular CORS headers still have to be there.
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("a remote preflight is not granted the private network", async () => {
    // A deployed instance never advertises it to remote callers.
    const response = await preflight(false);
    expect(response.headers.get("access-control-allow-private-network")).toBeNull();
  });

  test("ordinary requests are unaffected", async () => {
    const { api } = setup();
    const response = await api(new Request("http://localhost/api/check_admin_key"), {
      local: true,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-private-network")).toBeNull();
  });
});
