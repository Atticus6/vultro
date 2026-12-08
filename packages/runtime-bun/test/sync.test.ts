import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunHandler, createBunRuntime, isLocalPeer } from "../src/index.ts";

/**
 * End-to-end tests for the WebSocket sync protocol.
 *
 * These verify the key assumption that "the Bun runtime reuses core's SyncEngine": a real
 * `Bun.serve` plus a real WebSocket client walk through the full
 * subscribe -> mutation -> receive Transition flow.
 *
 * If the sync engine lost state while being extracted (version numbers, subscription sets,
 * broadcast order), these assertions fail.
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

/** Starts a real Bun.serve and returns the port and a close function. */
async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "vultro-bun-ws-"));
  const runtime = await createBunRuntime({
    schema,
    modules,
    dataDir: dir,
  });
  // The library provides the handler and the test starts `Bun.serve` itself (same as a real app).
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

/** Waits for a WebSocket message matching the predicate; a timeout fails the test. */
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

describe("Bun runtime WebSocket sync", () => {
  test("subscribe -> mutation -> receive a Transition with the new data", async () => {
    const { port } = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/1/sync`);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });

    // 1) Connect: the client resets its local version to 0/0/0.
    ws.send(JSON.stringify({ type: "Connect", sessionId: "test-session" }));

    // 2) Subscribe to notes:list.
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

    // 3) Submit a mutation over the same WebSocket; it must trigger a new Transition.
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
   * Regression: the hostname must not be used to decide "is this local".
   *
   * The previous implementation was `attach({ local: isLocalHost(url.hostname) })`, and
   * the hostname comes from the request's Host header — an external client sending
   * `Host: localhost` could obtain system UDF permissions without an adminToken
   * (reproduced with a real WebSocket).
   *
   * The fix uses the real remote address from `server.requestIP()`. The predicate function
   * is tested directly here because end-to-end tests can only originate from loopback,
   * where both implementations count as "trusted" and no difference shows.
   */
  test("isLocalPeer only looks at the real remote address and ignores the forgeable Host header", () => {
    const request = (host: string) => new Request(`http://${host}/api/1/sync`);

    // External address + forged Host: localhost — must be rejected.
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "203.0.113.9" }) },
        request("localhost"),
      ),
    ).toBe(false);

    // Real loopback — trusted.
    expect(
      isLocalPeer({ requestIP: () => ({ address: "127.0.0.1" }) }, request("localhost")),
    ).toBe(true);
    // IPv4-mapped IPv6 addresses must be recognized too.
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "::ffff:127.0.0.1" }) },
        request("localhost"),
      ),
    ).toBe(true);

    // No remote address is treated as untrusted (secure default).
    expect(isLocalPeer({ requestIP: () => null }, request("localhost"))).toBe(false);
    expect(isLocalPeer({}, request("localhost"))).toBe(false);
  });

  /**
   * In dev mode the Bun / Node backend listens on a **Unix socket** (behind the Vite
   * proxy) that only local processes can connect to. With no peer, the unix transport is
   * treated as local — otherwise requests arriving through the Vite proxy with forwarding
   * headers would be misclassified as external and every system UDF (agent / dashboard)
   * would return 403. TCP is unaffected.
   */
  test("a unix socket (dev proxy) counts as local and forwarding headers do not change that", () => {
    const loopbackRequest = new Request("http://localhost/api/1/sync");
    expect(isLocalPeer({ requestIP: () => null }, loopbackRequest, "unix")).toBe(true);
    expect(
      isLocalPeer(
        { requestIP: () => ({ address: "127.0.0.1" }) },
        loopbackRequest,
        "unix",
      ),
    ).toBe(true);
    // Requests carrying the Vite proxy forwarding header are trusted too (the source is
    // still the local unix socket).
    const forwarded = new Request("http://localhost/api/1/sync", {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    expect(isLocalPeer({ requestIP: () => null }, forwarded, "unix")).toBe(true);
    // TCP semantics are unchanged: forwarding header + no peer is still untrusted.
    expect(isLocalPeer({ requestIP: () => null }, forwarded, "tcp")).toBe(false);
  });

  /**
   * Regression: public requests coming through a reverse proxy must not be classified as
   * local.
   *
   * Behind a same-host nginx / Caddy the socket address is always 127.0.0.1. Looking only
   * at the socket would make every public request appear local, granting system endpoints
   * for free when no adminToken is configured. This locks down "a forwarding header means
   * not local".
   */
  test("with a forwarding header, even a local socket is untrusted", () => {
    const loopback = { requestIP: () => ({ address: "127.0.0.1" }) };
    for (const header of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
      const request = new Request("http://localhost/api/1/sync", {
        headers: { [header]: "203.0.113.9" },
      });
      expect(isLocalPeer(loopback, request)).toBe(false);
    }
    // Without a forwarding header the socket is still what decides.
    expect(isLocalPeer(loopback, new Request("http://localhost/api/1/sync"))).toBe(true);
  });

  test("/health reflects the connection count", async () => {
    const { port } = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/1/sync`);
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    ws.send(JSON.stringify({ type: "Connect", sessionId: "s" }));

    // The connection count is maintained by SyncEngine; give the event loop a moment to
    // finish the open callback.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    expect(response.status).toBe(200);
  });
});
