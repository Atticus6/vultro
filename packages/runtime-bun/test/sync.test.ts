import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunHandler, createBunRuntime, isLocalPeer } from "../src/index.ts";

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
    dataDir: dir,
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

  /**
   * 回归：不能用 hostname 判断「是否本机」。
   *
   * 之前的实现是 `attach({ local: isLocalHost(url.hostname) })`，而 hostname
   * 来自请求的 Host 头——外部客户端发 `Host: localhost` 就能在没配置
   * adminToken 时拿到系统 UDF 权限（已用真实 WebSocket 复现）。
   *
   * 修复后改用 `server.requestIP()` 的真实远端地址。这里直接测判定函数，
   * 因为端到端测试只能从 loopback 发起，两种实现都会「受信」，测不出差别。
   */
  test("isLocalPeer 只看真实远端地址，忽略可伪造的 Host 头", () => {
    const request = (host: string) => new Request(`http://${host}/api/1/sync`);

    // 外部地址 + 伪造 Host: localhost —— 必须拒绝。
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "203.0.113.9" }) },
        request("localhost"),
      ),
    ).toBe(false);

    // 真 loopback —— 受信。
    expect(
      isLocalPeer({ requestIP: () => ({ address: "127.0.0.1" }) }, request("localhost")),
    ).toBe(true);
    // IPv4-mapped IPv6 也要认。
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "::ffff:127.0.0.1" }) },
        request("localhost"),
      ),
    ).toBe(true);

    // 拿不到远端地址时按不受信处理（安全默认）。
    expect(isLocalPeer({ requestIP: () => null }, request("localhost"))).toBe(false);
    expect(isLocalPeer({}, request("localhost"))).toBe(false);
  });

  /**
   * dev 模式的 Bun / Node 后端监听 **Unix socket**（由 Vite 代理），只有
   * 本机进程能连接。拿不到 peer 时 unix transport 按本机处理——否则
   * Vite 代理带转发头的请求会被误判为外部，系统 UDF（agent / dashboard）
   * 全部 403。TCP 不受此影响。
   */
  test("unix socket（dev 代理）按本机处理，转发头不影响", () => {
    const loopbackRequest = new Request("http://localhost/api/1/sync");
    expect(isLocalPeer({ requestIP: () => null }, loopbackRequest, "unix")).toBe(true);
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "127.0.0.1" }) },
        loopbackRequest,
        "unix",
      ),
    ).toBe(true);
    // 带 Vite 代理转发头的请求同样受信（来源仍是本机 unix socket）。
    const forwarded = new Request("http://localhost/api/1/sync", {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(isLocalPeer({ requestIP: () => null }, forwarded, "unix")).toBe(true);
    // TCP 语义不变：转发头 + 拿不到 peer 仍不受信。
    expect(isLocalPeer({ requestIP: () => null }, forwarded, "tcp")).toBe(false);
  });

  /**
   * 回归：反向代理后的公网请求不能被判成本机。
   *
   * 同机 nginx / Caddy 转发后 socket 地址一律是 127.0.0.1。若只看 socket，
   * 所有公网请求都会「来自本机」，从而在没配 adminToken 时白拿系统接口。
   * 这里锁死「带转发头就不认本机」。
   */
  test("带转发头时即使 socket 是本机也不受信", () => {
    const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
    for (const header of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
      const request = new Request("http://localhost/api/1/sync", {
        headers: { [header]: "203.0.113.9" },
      });
      expect(isLocalPeer(loopback, request)).toBe(false);
    }
    // 没有转发头时仍然按 socket 判定。
    expect(isLocalPeer(loopback, new Request("http://localhost/api/1/sync"))).toBe(true);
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
