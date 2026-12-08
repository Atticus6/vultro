import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentStatusPath,
  readAgentStatus,
  readyAgentStatus,
  startAgentStatus,
  stopAgentStatus,
  waitUntilBackendReady,
} from "../src/agent-status.ts";

/**
 * Lifecycle tests for agent/status.json:
 * start (create/reset) → ready (health passes) → stop (dev server closed).
 * They only cover the file state machine and health polling, never a real Vite
 * dev server.
 */

const created: string[] = [];
const servers: Array<{ stop(): Promise<void> }> = [];

afterEach(async () => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
});

function tempDataDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "vultro-agent-"));
  created.push(directory);
  return directory;
}

describe("agent status file", () => {
  test("start creates the initial state (ready=false, stopped=false)", () => {
    const dataDir = tempDataDir();
    const status = startAgentStatus(dataDir, {
      pid: 4242,
      runtime: "bun",
      storage: "local",
      docStore: "sqlite",
      backendUrl: "http://127.0.0.1:8788",
    });

    expect(status).toMatchObject({
      statusVersion: 1,
      pid: 4242,
      runtime: "bun",
      storage: "local",
      docStore: "sqlite",
      backendUrl: "http://127.0.0.1:8788",
      ready: false,
      stopped: false,
    });
    expect(status?.startedAt).toBeString();
    expect(status?.updatedAt).toBeString();

    // The on-disk location and content agree.
    const path = agentStatusPath(dataDir);
    expect(existsSync(path)).toBe(true);
    const onDisk = JSON.parse(readFileSync(path, "utf8")) as { pid: number };
    expect(onDisk.pid).toBe(4242);
    expect(readAgentStatus(dataDir)?.pid).toBe(4242);
  });

  test("ready sets the flag and keeps startedAt", () => {
    const dataDir = tempDataDir();
    const started = startAgentStatus(dataDir, {
      pid: 1,
      runtime: "node",
      backendUrl: "http://127.0.0.1:8789",
    });

    const ready = readyAgentStatus(dataDir)!;
    expect(ready.ready).toBe(true);
    expect(ready.stopped).toBe(false);
    expect(ready.startedAt).toBe(started!.startedAt);
    expect(ready.runtime).toBe("node");
  });

  test("stop sets the flag and keeps ready", () => {
    const dataDir = tempDataDir();
    startAgentStatus(dataDir, { pid: 1, runtime: "cloudflare", backendUrl: "x" });
    readyAgentStatus(dataDir);

    const stopped = stopAgentStatus(dataDir)!;
    expect(stopped.stopped).toBe(true);
    expect(stopped.ready).toBe(true);
  });

  test("a second start resets stopped and refreshes startedAt", async () => {
    const dataDir = tempDataDir();
    startAgentStatus(dataDir, { pid: 1, runtime: "bun", backendUrl: "a" });
    stopAgentStatus(dataDir);
    const before = readAgentStatus(dataDir)!;
    expect(before.stopped).toBe(true);

    // Wait a moment so the timestamps differ.
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 5));
    const restarted = startAgentStatus(dataDir, {
      pid: 99,
      runtime: "bun",
      backendUrl: "b",
    })!;
    expect(restarted.stopped).toBe(false);
    expect(restarted.ready).toBe(false);
    expect(restarted.pid).toBe(99);
    expect(restarted.backendUrl).toBe("b");
    expect(
      restarted.startedAt !== before.startedAt ||
        restarted.updatedAt !== before.updatedAt,
    ).toBe(true);
  });

  test("ready / stop are no-ops without a start", () => {
    const dataDir = tempDataDir();
    expect(readyAgentStatus(dataDir)).toBeUndefined();
    expect(stopAgentStatus(dataDir)).toBeUndefined();
    expect(existsSync(agentStatusPath(dataDir))).toBe(false);
  });

  test("a corrupt status file counts as missing and start recreates it", () => {
    const dataDir = tempDataDir();
    const path = agentStatusPath(dataDir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{ not json", "utf8");
    expect(readAgentStatus(dataDir)).toBeUndefined();

    const status = startAgentStatus(dataDir, {
      pid: 7,
      runtime: "bun",
      backendUrl: "http://127.0.0.1:1",
    });
    expect(status?.pid).toBe(7);
  });

  test("fails silently when the data directory is not writable", () => {
    // Use an existing file path as a directory so mkdirSync fails.
    const dataDir = tempDataDir();
    const blocker = join(dataDir, "agent");
    writeFileSync(blocker, "not a directory", "utf8");
    const status = startAgentStatus(dataDir, {
      pid: 1,
      runtime: "bun",
      backendUrl: "x",
    });
    expect(status).toBeUndefined();
  });
});

describe("waitUntilBackendReady", () => {
  test("returns true as soon as health answers 200 (requesting <backendUrl>/health)", async () => {
    let requestedPath = "";
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        requestedPath = new URL(request.url).pathname;
        return Response.json({ ok: true });
      },
    });
    servers.push({ stop: () => server.stop(true) });

    const ready = await waitUntilBackendReady(`http://127.0.0.1:${server.port}/v1`, {
      intervalMs: 20,
    });
    expect(ready).toBe(true);
    // backendUrl already includes the /v1 prefix, so health sits below it.
    expect(requestedPath).toBe("/v1/health");
  });

  test("returns false on timeout when health keeps failing", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("nope", { status: 500 }),
    });
    servers.push({ stop: () => server.stop(true) });

    const ready = await waitUntilBackendReady(`http://127.0.0.1:${server.port}`, {
      timeoutMs: 120,
      intervalMs: 20,
    });
    expect(ready).toBe(false);
  });

  test("a refused connection (backend not started) also counts as not ready", async () => {
    const ready = await waitUntilBackendReady("http://127.0.0.1:1", {
      timeoutMs: 150,
      intervalMs: 20,
    });
    expect(ready).toBe(false);
  });

  test("isCancelled abandons polling immediately", async () => {
    const startedAt = Date.now();
    const ready = await waitUntilBackendReady("http://127.0.0.1:1", {
      timeoutMs: 10_000,
      intervalMs: 20,
      isCancelled: () => true,
    });
    expect(ready).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
