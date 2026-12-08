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
 * Policy and integration tests for `vultro mcp`.
 *
 * The protocol layer belongs to the official SDK; these tests connect a real
 * McpServer through InMemoryTransport to verify tool registration, write-tool
 * gating, function policy (internal / allowlist / kind) and status file
 * discovery. The backend is faked with Bun.serve.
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

/** Fake dev server: health, system UDFs and public function calls. */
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
          // Matches system.ts's real response: the root component key is null.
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

/** Connects an McpServer and an SDK Client, returning the client and its state. */
async function connectClient(options: McpOptions) {
  const state = createMcpState(options);
  const server = createMcpServer(state, "0.0.0-test");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, state };
}

describe("backend URL discovery", () => {
  test("--url and --port take precedence", () => {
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

  test("status file: only ready, not stopped and a live pid count as active", () => {
    const root = tempDir();
    const statusDir = join(root, ".vultro", "agent");
    mkdirSync(statusDir, { recursive: true });
    const write = (record: Record<string, unknown>) =>
      writeFileSync(join(statusDir, "status.json"), JSON.stringify(record), "utf8");

    write({ ready: false, stopped: false, backendUrl: "http://x:1", pid: process.pid });
    expect(findActiveAgentStatus(root)).toBeUndefined();

    write({ ready: true, stopped: true, backendUrl: "http://x:1", pid: process.pid });
    expect(findActiveAgentStatus(root)).toBeUndefined();

    // Dead pid: a stale file left behind by a dev server that crashed.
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

  test("finds the status file by walking up from a subdirectory", () => {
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

  test("VULTRO_URL is the fallback", () => {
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

  test("returns undefined when every source is missing", () => {
    expect(resolveBackendUrl(baseOptions())).toBeUndefined();
  });

  test("mcpOptionsFromCli reads VULTRO_MCP_ALLOW_WRITES", () => {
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

describe("MCP policy", () => {
  test("allowlist matching: glob / prefix / exact", () => {
    expect(matchesAllowlist("messages:list", ["messages:*"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["messages:"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["messages:list"])).toBe(true);
    expect(matchesAllowlist("messages:list", ["*"])).toBe(true);
    expect(matchesAllowlist("todos:add", ["messages:*"])).toBe(false);
    expect(matchesAllowlist("messages:list", [])).toBe(false);
  });

  test("internal functions are rejected by default and --allow-internal unlocks them", async () => {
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

  test("a kind mismatch reports the correct tool", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url }));
    await expect(
      resolveFunction(state, backend.url, "todos:add", "query"),
    ).rejects.toThrow(/是 mutation，不是 query/);
  });

  test("an unknown function lists available functions of the same kind", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url }));
    await expect(
      resolveFunction(state, backend.url, "messages:missing", "query"),
    ).rejects.toThrow(/messages:list/);
  });

  test("functions outside the allowlist are rejected", async () => {
    const backend = startFakeBackend();
    const state = createMcpState(baseOptions({ cwd: backend.url, allow: ["todos:*"] }));
    await expect(
      resolveFunction(state, backend.url, "messages:list", "query"),
    ).rejects.toThrow(/不在 MCP 白名单内/);
  });
});

describe("MCP server (SDK integration)", () => {
  test("read-only mode registers no write tools; --writes registers them", async () => {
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

  test("run_query hits the real backend", async () => {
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

  test("status reports why when no backend is found", async () => {
    const { client } = await connectClient(baseOptions());
    const result = await client.callTool({ name: "status", arguments: {} });
    expect(result.isError).toBe(true);
    const text =
      (result.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const payload = JSON.parse(text) as { ok: boolean; error: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toContain("vultro dev");
  });

  test("status probes the real backend", async () => {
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

  test("list_tables and table_data use the system UDFs", async () => {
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

  test("write tools work under --writes", async () => {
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

  test("calling an internal function over MCP fails by default", async () => {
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
