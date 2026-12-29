/**
 * 官方 Convex 客户端兼容性测试。
 *
 * 用 `convex/browser` 的 `ConvexClient` 直连一个本机 Bun.serve：
 * - HTTP 走 `/api/query` / `/api/mutation`；
 * - 订阅走 WebSocket `/api/<version>/sync`。
 *
 * 这个测试是「协议兼容」的硬性证明：客户端完全不认识我们的实现。
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { ConvexClient } from "convex/browser";

import { createHttpHandler } from "../src/http.ts";
import { SyncEngine } from "../src/sync.ts";
import type { SyncConnection } from "../src/sync.ts";
import { createTestEngine } from "./helpers.ts";

describe("official convex client", () => {
  let server: ReturnType<typeof Bun.serve>;
  let sync: SyncEngine;
  let closeEngine: () => void;
  const connections = new Map<unknown, SyncConnection>();

  beforeAll(async () => {
    const { engine, close } = await createTestEngine();
    closeEngine = close;
    sync = new SyncEngine({ engine, pingIntervalMs: 60_000 });
    const http = createHttpHandler(engine);

    server = Bun.serve({
      port: 0,
      fetch(request, bunServer) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/sync")) {
          if (bunServer.upgrade(request, { data: undefined })) return undefined;
          return new Response("upgrade failed", { status: 500 });
        }
        // 文件下载是相对路径，测试里补上 origin。
        return http(request);
      },
      websocket: {
        open(ws) {
          connections.set(ws, sync.attach(ws as never));
        },
        message(ws, raw) {
          const connection = connections.get(ws);
          if (!connection) return;
          const text =
            typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          void sync.receive(connection, text);
        },
        close(ws) {
          const connection = connections.get(ws);
          if (connection) sync.detach(connection);
          connections.delete(ws);
        },
      },
    });
  });

  afterAll(async () => {
    sync.close();
    server.stop(true);
    closeEngine();
  });

  test("query / mutation / 实时订阅", async () => {
    const client = new ConvexClient(`http://127.0.0.1:${server.port}`, {
      logger: false,
      skipConvexDeploymentUrlCheck: true,
    });
    try {
      const id = await client.mutation(
        "messages:send" as never,
        {
          room: "official",
          author: "client",
          body: "from official client",
        } as never,
      );
      expect(typeof id).toBe("string");

      const list = (await client.query(
        "messages:list" as never,
        {
          room: "official",
        } as never,
      )) as Array<{ body: string }>;
      expect(list).toHaveLength(1);
      expect(list[0]?.body).toBe("from official client");

      // 实时订阅：先拿到初始值，再等 mutation 触发的更新。
      const updates: number[] = [];
      const unsubscribe = client.onUpdate(
        "messages:list" as never,
        { room: "official" } as never,
        (value) => {
          updates.push((value as unknown[]).length);
        },
      );

      const deadline = Date.now() + 3000;
      while (updates.length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(updates[0]).toBe(1);

      await client.mutation(
        "messages:send" as never,
        {
          room: "official",
          author: "client",
          body: "second",
        } as never,
      );

      while ((updates.at(-1) ?? 0) < 2 && Date.now() < deadline)
        await Bun.sleep(10);
      expect(updates.at(-1)).toBe(2);

      unsubscribe();
    } finally {
      await client.close();
    }
  }, 15_000);
});
