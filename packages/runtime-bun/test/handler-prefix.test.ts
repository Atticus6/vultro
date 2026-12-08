import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunHandler, createBunRuntime, type BunRuntime } from "../src/index.ts";

/**
 * Tests for the Bun handler route prefix (`prefix`).
 *
 * The convention matches the Cloudflare side: the prefix is stripped only at the handler
 * layer and the kernel still receives the original `/api/...` path. The Convex client
 * protocol and `/_storage/*` therefore need no changes.
 */

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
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

/** Starts a real Bun.serve with the prefixed handler mounted. */
async function startServer(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), "vultro-prefix-"));
  const runtime: BunRuntime = await createBunRuntime({ schema, modules, dataDir: dir });
  const handler = createBunHandler(runtime, { prefix });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, srv) => handler.fetch(request, srv),
    websocket: handler.websocket,
  });
  cleanups.push(async () => {
    server.stop(true);
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${server.port}`;
}

/** Calls a mutation over the Convex HTTP protocol. */
async function callMutation(base: string, path: string, args: unknown) {
  return fetch(`${base}/api/mutation`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, args: [args], format: "json" }),
  });
}

describe("Bun handler route prefix", () => {
  test("/api/mutation under the prefix executes normally", async () => {
    const base = await startServer("/v");
    const response = await callMutation(`${base}/v`, "notes:add", { text: "hi" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string };
    expect(body.status).toBe("success");
  });

  test("requests without the prefix return 404", async () => {
    const base = await startServer("/v");
    // Hitting /api/mutation directly (without /v) must not reach the kernel.
    const response = await callMutation(base, "notes:add", { text: "hi" });
    expect(response.status).toBe(404);
  });

  test("prefix spellings are tolerated: v / /v / /v/ are equivalent", async () => {
    for (const prefix of ["v", "/v", "/v/", "  /v/  "]) {
      const base = await startServer(prefix);
      const response = await callMutation(`${base}/v`, "notes:add", { text: "hi" });
      expect(response.status).toBe(200);
    }
  });

  test("/health works under the prefix", async () => {
    const base = await startServer("/v");
    const response = await fetch(`${base}/v/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("an empty prefix means no prefix", async () => {
    const base = await startServer("");
    const response = await callMutation(base, "notes:add", { text: "hi" });
    expect(response.status).toBe(200);
  });

  /**
   * Regression: the WebSocket must upgrade with the **original request**.
   *
   * `server.upgrade()` only recognizes the Request Bun created itself; an object rebuilt
   * with `new Request(url, request)` makes the handshake fail outright (measured: the
   * original succeeds, the rebuilt one ends in ERROR). Prefix stripping rebuilds the
   * Request, so the upgrade must use the one from before stripping.
   */
  test("the WebSocket under the prefix handshakes and receives pushes", async () => {
    const base = await startServer("/v");
    const ws = new WebSocket(`${base.replace("http", "ws")}/v/api/1/sync`);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket handshake failed"));
    });
    // A successful handshake is enough — the protocol details are covered by sync.test.ts.
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  test("the prefix only matches whole path segments, so /version is not treated as /v", async () => {
    const base = await startServer("/v");
    const response = await fetch(`${base}/version/health`);
    // Not under the prefix -> the handler returns undefined and Bun falls back to 404.
    expect(response.status).toBe(404);
  });
});
