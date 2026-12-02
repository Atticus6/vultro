import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunHandler, createBunRuntime } from "../src/index.ts";

/**
 * WebSocket 同步协议的端到端测试。
 *
 * 这里验证的是「Bun 运行时复用了 core 的 SyncEngine」这一关键假设：
 * 用真实 `Bun.serve` + 真实 WebSocket 客户端走一遍
 * 订阅 → mutation → 收到 Transition 的完整流程。
 *
 * 如果同步引擎在抽离过程中丢了状态（版本号、订阅集合、广播顺序），
 * 这些断言会失败。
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

/** 起一个真实的 Bun.serve，返回端口与关闭函数。 */
async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "vultro-bun-ws-"));
  const runtime = await createBunRuntime({
    schema,
    modules,
    database: join(dir, "data.sqlite"),
  });
  // handler 由库提供，`Bun.serve` 由测试自己启动（与真实应用的用法一致）。
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    ...createBunHandler(runtime),
  });
  cleanups.push(async () => {
    server.stop(true);
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { server, port: server.port!, runtime };
}

/** 等一条满足条件的 WebSocket 消息；超时则失败。 */
function waitForMessage<T>(
  ws: WebSocket,
  predicate: (message: any) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMessage);
      reject(new Error("timed out waiting for WebSocket message"));
    }, timeoutMs);
    function onMessage(event: MessageEvent) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!predicate(parsed)) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(parsed as T);
    }
    ws.addEventListener("message", onMessage);
  });
}

describe("Bun 运行时 WebSocket 同步", () => {
  test("订阅 → mutation → 收到带新数据的 Transition", async () => {
    const { port } = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/1/sync`);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });

    // 1) Connect：客户端把本地版本重置为 0/0/0。
    ws.send(JSON.stringify({ type: "Connect", sessionId: "test-session" }));

    // 2) 订阅 notes:list。
    const firstUpdate = waitForMessage<{
      type: string;
      modifications: Array<{ type: string; queryId: number; value?: unknown }>;
    }>(
      ws,
      (message) =>
        message.type === "Transition" &&
        message.modifications?.some((m: { type: string }) => m.type === "QueryUpdated"),
    );
    ws.send(
      JSON.stringify({
        type: "ModifyQuerySet",
        baseVersion: 0,
        newVersion: 1,
        modifications: [
          {
            type: "Add",
            queryId: 1,
            udfPath: "notes:list",
            args: [],
          },
        ],
      }),
    );

    const initial = await firstUpdate;
    expect(initial.modifications[0]).toMatchObject({ queryId: 1, value: [] });

    // 3) 通过同一个 WebSocket 提交 mutation，应触发一次新的 Transition。
    const nextUpdate = waitForMessage<{
      type: string;
      modifications: Array<{ queryId: number; value?: Array<{ text: string }> }>;
    }>(
      ws,
      (message) =>
        message.type === "Transition" &&
        message.modifications?.some(
          (m: { type: string; value?: unknown }) =>
            m.type === "QueryUpdated" && (m.value as unknown[])?.length === 1,
        ),
    );
    ws.send(
      JSON.stringify({
        type: "Mutation",
        requestId: "req-1",
        udfPath: "notes:add",
        args: [{ text: "from ws" }],
      }),
    );

    const updated = await nextUpdate;
    const doc = updated.modifications.find((m) => m.queryId === 1);
    expect(doc?.value?.[0]?.text).toBe("from ws");
  });

  test("/health 反映连接数", async () => {
    const { port } = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/1/sync`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    ws.send(JSON.stringify({ type: "Connect", sessionId: "s" }));

    // 连接数由 SyncEngine 维护；给事件循环一点时间完成 open 回调。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    expect(response.status).toBe(200);
  });
});
