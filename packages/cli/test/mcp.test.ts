import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defaultOptions } from "../src/args.ts";
import {
  createMcpServer,
  createMcpState,
  findActiveAgentStatus,
  matchesAllowlist,
  mcpOptionsFromCli,
  resolveBackendUrl,
  resolveFunction,
  McpPolicyError,
  type McpOptions,
} from "../src/mcp.ts";

/**
 * `vultro mcp` 的策略与集成测试。
 *
 * 协议层由官方 SDK 负责；这里用 InMemoryTransport 连接真实的 McpServer，
 * 验证工具注册、写工具门控、函数策略（internal / 白名单 / 类型）以及
 * 状态文件发现。后端用 Bun.serve 伪造。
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
  delete process.env.VULTRO_ADMIN_TOKEN;
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "vultro-mcp-"));
  created.push(directory);
  return directory;
}

/** 伪造 dev server：health、系统 UDF、公开函数调用。 */
function startFakeBackend() {
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/health" || url.pathname === "/v1/health") {
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith("/api/query")) {
        const body = (await request.json()) as { path?: string; args?: unknown };
        if (body.path === "_system/frontend/modules:listForAllComponents") {
          // 与 system.ts 的真实返回一致：根组件 key 为 null。
          return Response.json({
            status: "success",
            value: [
              [
                null,
                [
                  [
                    "messages.js",
                    {
                      functions: [
                        {
                          name: "list",
                          udfType: "Query",
                          visibility: { kind: "public" },
                        },
                        {
                          name: "secret",
                          udfType: "Query",
                          visibility: { kind: "internal" },
                        },
                      ],
                    },
                  ],
                  [
                    "todos.js",
                    {
                      functions: [
                        {
                          name: "add",
                          udfType: "Mutation",
                          visibility: { kind: "public" },
                        },
                      ],
                    },
                  ],
                ],
              ],
            ],
          });
        }
        if (body.path === "_system/frontend/getTableMapping") {
          return Response.json({ status: "success", value: { 1: "messages" } });
        }
        return Response.json({
          status: "success",
          value: { queried: body.path ?? null },
        });
      }
      if (
        url.pathname.endsWith("/api/mutation") ||
        url.pathname.endsWith("/api/action")
      ) {
        const body = (await request.json()) as { path?: string };
        return Response.json({ status: "success", value: { ran: body.path ?? null } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push({ stop: () => server.stop(true) });
  return { server, url: `http://localhost:${server.port}` };
}

function baseOptions(overrides: Partial<McpOptions> = {}): McpOptions {
  return {
    writes: false,
    allowInternal: false,
    allow: [],
    cwd: tempDir(),
    ...overrides,
  };
}

/** 连接一个 McpServer 与 SDK Client，返回 client 与其状态。 */
async function connectClient(options: McpOptions) {
  const state = createMcpState(options);
  const server = createMcpServer(state, "0.0.0-test");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, state };
}

describe("后端地址发现", () => {
  test("--url 与 --port 优先", () => {
    const options = baseOptions({ url: "http://example.com/v1/", port: 1234 });
    expect(resolveBackendUrl(options)).toEqual({
      url: "http://example.com/v1",
      source: "--url",
    });
    expect(resolveBackendUrl({ ...options, url: undefined })).toEqual({
      url: "http://localhost:1234",
      source: "--port",
    });
  });

  test("状态文件：ready 且未 stopped 且 pid 存活才算活跃", () => {
    const root = tempDir();
    const statusDir = join(root, ".vultro", "agent");
    mkdirSync(statusDir, { recursive: true });
    const write = (record: Record<string, unknown>) =>
      writeFileSync(join(statusDir, "status.json"), JSON.stringify(record), "utf8");

    write({ ready: false, stopped: false, backendUrl: "http://x:1", pid: process.pid });
    expect(findActiveAgentStatus(root)).toBeUndefined();

    write({ ready: true, stopped: true, backendUrl: "http://x:1", pid: process.pid });
    expect(findActiveAgentStatus(root)).toBeUndefined();

    // pid 已死：异常退出的 dev server 留下的陈旧文件。
    const dead = Bun.spawnSync(["bun", "-e", "process.exit(0)"]);
    write({ ready: true, stopped: false, backendUrl: "http://x:1", pid: dead.pid });
    expect(findActiveAgentStatus(root)).toBeUndefined();

    write({
      ready: true,
      stopped: false,
      backendUrl: "http://localhost:8788/v1",
      pid: process.pid,
    });
    expect(findActiveAgentStatus(root)?.backendUrl).toBe("http://localhost:8788/v1");
  });

  test("状态文件从子目录向上查找", () => {
    const root = tempDir();
    const nested = join(root, "apps", "demo");
    mkdirSync(join(nested, "src"), { recursive: true });
    mkdirSync(join(root, ".vultro", "agent"), { recursive: true });
    writeFileSync(
      join(root, ".vultro", "agent", "status.json"),
      JSON.stringify({
        ready: true,
        stopped: false,
        backendUrl: "http://localhost:8787/v1",
        pid: process.pid,
      }),
      "utf8",
    );
    expect(resolveBackendUrl(baseOptions({ cwd: join(nested, "src") }))).toEqual({
      url: "http://localhost:8787/v1",
      source: join(".vultro", "agent", "status.json"),
    });
  });

  test("VULTRO_URL 作为兜底", () => {
    process.env.VULTRO_URL = "http://fallback:9999";
    try {
      expect(resolveBackendUrl(baseOptions())).toEqual({
        url: "http://fallback:9999",
        source: "VULTRO_URL",
      });
    } finally {
      delete process.env.VULTRO_URL;
    }
  });

  test("全部来源缺失时返回 undefined", () => {
    expect(resolveBackendUrl(baseOptions())).toBeUndefined();
  });

  test("mcpOptionsFromCli 读取 VULTRO_MCP_ALLOW_WRITES", () => {
    const cli = {
      ...defaultOptions(),
      command: "mcp" as const,
      mcpPort: 8788,
      dir: "/tmp",
    };
    const options = mcpOptionsFromCli(cli);
    expect(options.port).toBe(8788);
    expect(options.writes).toBe(false);
    expect(options.cwd).toBe("/tmp");
  });
});

describe("MCP 策略", () => {
  test("白名单匹配：glob / 前缀 / 精确", () => {
    expect(matchesAllowlist("messages:list", ["messages:*"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["messages:"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["messages:list"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["*"])).toBe(true);
    expect(matchesAllowlist("todos:add", ["messages:*"])).toBe(false);
    expect(matchesAllowlist("messages:list", [])).toBe(false);
  });

  test("internal 函数默认拒绝，--allow-internal 解锁", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url }));
    await expect(
      resolveFunction(state, backend.url, "messages:secret", "query"),
    ).rejects.toThrow(McpPolicyError);

    const stateAllowed = createMcpState(
      baseOptions({ cwd: backend.url, allowInternal: true }),
    );
    const spec = await resolveFunction(
      stateAllowed,
      backend.url,
      "messages:secret",
      "query",
    );
    expect(spec.visibility).toBe("internal");
  });

  test("类型不匹配时报错并提示正确的工具", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url }));
    await expect(
      resolveFunction(state, backend.url, "todos:add", "query"),
    ).rejects.toThrow(/是 mutation，不是 query/);
  });

  test("未知函数列出同类型的可用函数", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url }));
    await expect(
      resolveFunction(state, backend.url, "messages:missing", "query"),
    ).rejects.toThrow(/messages:list/);
  });

  test("白名单外的函数被拒绝", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url, allow: ["todos:*"] }));
    await expect(
      resolveFunction(state, backend.url, "messages:list", "query"),
    ).rejects.toThrow(/不在 MCP 白名单内/);
  });
});

describe("MCP server（SDK 集成）", () => {
  test("只读模式不注册写工具，--writes 注册", async () => {
    const readOnly = await connectClient(baseOptions());
    const readOnlyTools = await readOnly.client.listTools();
    const readOnlyNames = readOnlyTools.tools.map((tool) => tool.name);
    expect(readOnlyNames).toContain("run_query");
    expect(readOnlyNames).not.toContain("run_mutation");
    expect(readOnlyNames).not.toContain("run_action");

    const writable = await connectClient(baseOptions({ writes: true }));
    const writableNames = (await writable.client.listTools()).tools.map(
      (tool) => tool.name,
    );
    expect(writableNames).toContain("run_mutation");
    expect(writableNames).toContain("run_action");
  });

  test("run_query 走真实后端", async () => {
    const backend = startFakeBackend();
    const { client } = await connectClient(
      baseOptions({ cwd: backend.url, url: backend.url }),
    );

    const result = await client.callTool({
      name: "run_query",
      arguments: { name: "messages:list", args: { limit: 5 } },
    });
    expect(result.isError).toBe(false);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { ok: boolean; value: unknown };
    expect(payload.ok).toBe(true);
    expect(payload.value).toEqual({ queried: "messages:list" });
  });

  test("未发现后端时 status 报告原因", async () => {
    const { client } = await connectClient(baseOptions());
    const result = await client.callTool({ name: "status", arguments: {} });
    expect(result.isError).toBe(true);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toContain("vultro dev");
  });

  test("status 探活真实后端", async () => {
    const backend = startFakeBackend();
    const { client } = await connectClient(
      baseOptions({ cwd: backend.url, url: backend.url }),
    );
    const result = await client.callTool({ name: "status", arguments: {} });
    expect(result.isError).toBe(false);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { ok: boolean; reachable: boolean };
    expect(payload.reachable).toBe(true);
  });

  test("list_tables 与 table_data 走系统 UDF", async () => {
    const backend = startFakeBackend();
    const { client } = await connectClient(
      baseOptions({ cwd: backend.url, url: backend.url }),
    );

    const tables = await client.callTool({ name: "list_tables", arguments: {} });
    const tablesText =
      (tables.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(JSON.parse(tablesText)).toEqual({ ok: true, tables: ["messages"] });

    const data = await client.callTool({
      name: "table_data",
      arguments: { table: "messages" },
    });
    const dataText =
      (data.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(dataText) as { ok: boolean; table: string };
    expect(payload.table).toBe("messages");
  });

  test("写工具在 --writes 下可用", async () => {
    const backend = startFakeBackend();
    const { client } = await connectClient(
      baseOptions({ cwd: backend.url, url: backend.url, writes: true }),
    );
    const result = await client.callTool({
      name: "run_mutation",
      arguments: { name: "todos:add", args: { text: "hi" } },
    });
    expect(result.isError).toBe(false);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { ok: boolean; value: { ran: string } };
    expect(payload.value.ran).toBe("todos:add");
  });

  test("internal 函数经 MCP 调用默认失败", async () => {
    const backend = startFakeBackend();
    const { client } = await connectClient(
      baseOptions({ cwd: backend.url, url: backend.url }),
    );
    const result = await client.callTool({
      name: "run_query",
      arguments: { name: "messages:secret" },
    });
    expect(result.isError).toBe(true);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { error: string };
    expect(payload.error).toContain("internal");
  });
});
