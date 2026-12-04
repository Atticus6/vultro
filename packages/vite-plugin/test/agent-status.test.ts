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
 * agent/status.json 的生命周期测试：
 * start（创建/重置）→ ready（health 通过）→ stop（dev server 关闭）。
 * 只测文件状态机与 health 轮询，不启动真正的 Vite dev server。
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

describe("agent status 文件", () => {
  test("start 创建初始状态（ready=false, stopped=false）", () => {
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

    // 落盘位置与内容一致。
    const path = agentStatusPath(dataDir);
    expect(existsSync(path)).toBe(true);
    const onDisk = JSON.parse(readFileSync(path, "utf8")) as { pid: number };
    expect(onDisk.pid).toBe(4242);
    expect(readAgentStatus(dataDir)?.pid).toBe(4242);
  });

  test("ready 置位并保留 startedAt", () => {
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

  test("stop 置位并保留 ready", () => {
    const dataDir = tempDataDir();
    startAgentStatus(dataDir, { pid: 1, runtime: "cloudflare", backendUrl: "x" });
    readyAgentStatus(dataDir);

    const stopped = stopAgentStatus(dataDir)!;
    expect(stopped.stopped).toBe(true);
    expect(stopped.ready).toBe(true);
  });

  test("再次 start 重置 stopped 并刷新 startedAt", async () => {
    const dataDir = tempDataDir();
    startAgentStatus(dataDir, { pid: 1, runtime: "bun", backendUrl: "a" });
    stopAgentStatus(dataDir);
    const before = readAgentStatus(dataDir)!;
    expect(before.stopped).toBe(true);

    // 等一拍保证时间戳不同。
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

  test("没有 start 时 ready / stop 是 no-op", () => {
    const dataDir = tempDataDir();
    expect(readyAgentStatus(dataDir)).toBeUndefined();
    expect(stopAgentStatus(dataDir)).toBeUndefined();
    expect(existsSync(agentStatusPath(dataDir))).toBe(false);
  });

  test("损坏的状态文件按缺失处理，start 重建", () => {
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

  test("数据目录不可写时静默失败", () => {
    // 用一个必然存在的文件路径当目录，触发 mkdirSync 失败。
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
  test("health 200 时立即返回 true（请求 <backendUrl>/health）", async () => {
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
    // backendUrl 已含前缀 /v1，health 挂在前缀之下。
    expect(requestedPath).toBe("/v1/health");
  });

  test("health 一直失败时超时返回 false", async () => {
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

  test("连接拒绝（后端未启动）也算未就绪", async () => {
    const ready = await waitUntilBackendReady("http://127.0.0.1:1", {
      timeoutMs: 150,
      intervalMs: 20,
    });
    expect(ready).toBe(false);
  });

  test("isCancelled 立即放弃轮询", async () => {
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
