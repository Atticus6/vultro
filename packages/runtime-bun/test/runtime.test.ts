import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunRuntime, type BunRuntime } from "../src/index.ts";

/**
 * Integration tests for the Bun runtime.
 *
 * These run a real `Bun.SQL` + SQLite file (not an in-memory mock), so they cover the
 * most fragile parts of the "synchronous interface + asynchronous persistence" path:
 * commits reaching disk, data recovery after re-assembling the runtime in the same
 * process, and the complete request/response format of the Convex HTTP API.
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

/** Creates a temp directory + runtime; the returned paths let tests reopen the same database. */
async function setup(): Promise<{ runtime: BunRuntime; file: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "vultro-bun-"));
  const file = join(dir, "data.sqlite");
  const runtime = await createBunRuntime({
    schema,
    modules,
    // Passing a directory: the database lands in `<dir>/data.sqlite`.
    dataDir: dir,
  });
  cleanups.push(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, file, dir };
}

/** Calls a mutation over the Convex HTTP protocol. */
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

describe("Bun runtime", () => {
  test("a mutation can be read back through a query", async () => {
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

  test("data really hits disk: reopening the same SQLite file still reads it", async () => {
    const { runtime, file, dir } = await setup();
    await callMutation(runtime, "notes:add", { text: "persisted" });
    await runtime.close();

    // Re-assemble a runtime on the same file to simulate a process restart.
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

  test("_system/frontend/addDocument rejects invalid documents instead of killing the process", async () => {
    const { runtime } = await setup();
    /*
     * Regression: the handler used to call `ctx.db.insert` without `await`, so
     * schema validation ran after the mutation had already returned success. The
     * dashboard saw "saved" while nothing was written, and the rejection was an
     * unhandled promise rejection that exited `vultro dev --bun`.
     */
    const response = await runtime.handle(
      new Request("http://localhost/api/mutation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "_system/frontend/addDocument:default",
          args: [{ table: "notes", documents: [{ text: 42 }] }],
          format: "convex_encoded_json",
        }),
      }),
      // System UDFs are only reachable from the loopback interface (the dashboard
      // is meant to run locally or with an admin token).
      { local: true },
    );
    const body = (await response.json()) as {
      status: string;
      errorMessage?: string;
    };
    expect(body.status).toBe("error");
    expect(body.errorMessage).toContain("expected string");

    // The invalid document must not have been written.
    const list = await runtime.handle(
      new Request("http://localhost/api/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "notes:list",
          args: [{}],
          format: "convex_encoded_json",
        }),
      }),
      { local: true },
    );
    const listed = (await list.json()) as { status: string; value?: unknown[] };
    expect(listed.status).toBe("success");
    expect(listed.value).toEqual([]);
  });

  test("unknown paths return 404 and /health works", async () => {
    const { runtime } = await setup();
    const health = await runtime.handle(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    const missing = await runtime.handle(
      new Request("http://localhost/api/does-not-exist", { method: "POST" }),
    );
    expect(missing.status).toBe(404);
  });

  test("double-slash paths are normalized (the official dashboard's concatenation habit)", async () => {
    const { runtime } = await setup();
    // Tests the http API normalization directly: `//health` must equal `/health`.
    const response = await runtime.handle(new Request("http://localhost//health"));
    expect(response.status).toBe(200);
  });
});
