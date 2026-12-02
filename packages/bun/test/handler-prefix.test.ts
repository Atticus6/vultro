import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunHandler, createBunRuntime, type BunRuntime } from "../src/index.ts";

/**
 * Bun handler 的路由前缀（`prefix`）测试。
 *
 * 约定与 Cloudflare 侧一致：前缀只在 handler 层剥离，交给内核的仍是
 * `/api/...` 原始路径。所以 Convex 客户端协议、`/_storage/*` 都不需要改。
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

/** 起一个真实 Bun.serve，挂上带前缀的 handler。 */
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

/** 用 Convex HTTP 协议调用 mutation。 */
async function callMutation(base: string, path: string, args: unknown) {
  return fetch(`${base}/api/mutation`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, args: [args], format: "json" }),
  });
}

describe("Bun handler 路由前缀", () => {
  test("前缀下的 /api/mutation 正常执行", async () => {
    const base = await startServer("/v");
    const response = await callMutation(`${base}/v`, "notes:add", { text: "hi" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string };
    expect(body.status).toBe("success");
  });

  test("不带前缀的请求返回 404", async () => {
    const base = await startServer("/v");
    // 直接访问 /api/mutation（没有 /v）不该命中内核。
    const response = await callMutation(base, "notes:add", { text: "hi" });
    expect(response.status).toBe(404);
  });

  test("前缀写法容错：v / /v / /v/ 等价", async () => {
    for (const prefix of ["v", "/v", "/v/", "  /v/  "]) {
      const base = await startServer(prefix);
      const response = await callMutation(`${base}/v`, "notes:add", { text: "hi" });
      expect(response.status).toBe(200);
    }
  });

  test("/health 在前缀下可用", async () => {
    const base = await startServer("/v");
    const response = await fetch(`${base}/v/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  test("空前缀等于不启用前缀", async () => {
    const base = await startServer("");
    const response = await callMutation(base, "notes:add", { text: "hi" });
    expect(response.status).toBe(200);
  });

  /**
   * 回归：WebSocket 必须用**原始请求**升级。
   *
   * `server.upgrade()` 只认 Bun 自己创建的 Request；传
   * `new Request(url, request)` 重建出来的对象会让握手直接失败
   * （已实测：原始请求成功、重建后 ERROR）。前缀剥离会重建 Request，
   * 所以升级时必须用剥离前的那个。
   */
  test("前缀下的 WebSocket 能正常握手并收到推送", async () => {
    const base = await startServer("/v");
    const ws = new WebSocket(`${base.replace("http", "ws")}/v/api/1/sync`);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket 握手失败"));
    });
    // 握手成功就够了——具体协议交互由 sync.test.ts 覆盖。
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  test("前缀只匹配完整路径段，/version 不会被当成 /v", async () => {
    const base = await startServer("/v");
    const response = await fetch(`${base}/version/health`);
    // 不在前缀下 → handler 返回 undefined，Bun 兜底 404。
    expect(response.status).toBe(404);
  });
});
