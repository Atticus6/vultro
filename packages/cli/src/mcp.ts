import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { CliOptions } from "./args.ts";

/**
 * ============================================================================
 * `vultro mcp`: exposes the backend as an MCP server over stdio
 * ============================================================================
 *
 * Positioned like `concave mcp`: a long-running "translation layer" that turns
 * agent tool calls into HTTP calls against a **running dev server**. It does not
 * start a dev server or touch the database; it only discovers the backend
 * through the `.vultro/agent/status.json` written by `@vultro/vite-plugin`.
 *
 * The protocol layer uses the official `@modelcontextprotocol/sdk`: `McpServer`
 * + `StdioServerTransport` handle the handshake, version negotiation,
 * `tools/list` / `tools/call` dispatch and `ping`; this module only registers
 * tools and implements the policy.
 *
 * Security model (matching concave mcp):
 * - Read-only by default: `run_query` is always available; `run_mutation` /
 *   `run_action` need `--writes` or `VULTRO_MCP_ALLOW_WRITES=1`;
 * - internal functions are rejected by default (`--allow-internal` unlocks them;
 *   remote targets also need the admin key);
 * - `--allow "messages:*"` allowlist (glob / prefix);
 * - credentials come from `VULTRO_ADMIN_TOKEN`, sent as
 *   `Authorization: Convex <key>`; a local dev server needs none (the platform
 *   allows real local connections).
 */

/** Status file location relative to the project root (matching the `@vultro/vite-plugin` writer). */
const AGENT_STATUS_FILE = join(".vultro", "agent", "status.json");

/** `run_*` tool names → backend function kinds. */
const KIND_BY_TOOL = {
  run_query: "query",
  run_mutation: "mutation",
  run_action: "action",
} as const;

/** Function list cache TTL; a dev server's function set only changes after codegen. */
const SPEC_TTL_MS = 30_000;

/** Runtime options of the MCP server. */
export interface McpOptions {
  /** `--port <n>`: dev server port. */
  port?: number;
  /** `--url <url>`: backend URL (including prefix); overrides `--port`. */
  url?: string;
  /** Whether write tools are exposed. */
  writes: boolean;
  /** Whether internal functions may be called. */
  allowInternal: boolean;
  /** Function path allowlist (glob / prefix); an empty array means no restriction. */
  allow: string[];
  /** Starting directory for status file discovery. */
  cwd: string;
}

/** Extracts MCP options from CliOptions. */
export function mcpOptionsFromCli(options: CliOptions): McpOptions {
  return {
    port: options.mcpPort,
    url: options.mcpUrl,
    writes: options.mcpWrites === true || process.env.VULTRO_MCP_ALLOW_WRITES === "1",
    allowInternal: options.mcpAllowInternal === true,
    allow: options.mcpAllow ?? [],
    cwd: resolve(options.dir ?? process.cwd()),
  };
}

/** Mutable runtime state (function list cache, ...). */
export interface McpState {
  options: McpOptions;
  specCache: Map<string, { fetchedAt: number; functions: McpFunction[] }>;
}

export function createMcpState(options: McpOptions): McpState {
  return { options, specCache: new Map() };
}

/** The `status.json` fields we care about (shape after parse validation). */
interface AgentStatusRecord {
  backendUrl?: string;
  ready?: unknown;
  stopped?: unknown;
  pid?: unknown;
}

/**
 * Resolves the backend URL; when nothing resolves it returns undefined after
 * naming the sources it tried, so the `status` tool can tell the agent why
 * instead of silently hitting the wrong port.
 */
export function resolveBackendUrl(
  options: McpOptions,
): { url: string; source: string } | undefined {
  if (options.url) return { url: trimSlash(options.url), source: "--url" };
  if (options.port) {
    return { url: `http://localhost:${options.port}`, source: "--port" };
  }
  const status = findActiveAgentStatus(options.cwd);
  if (status?.backendUrl) {
    return { url: trimSlash(status.backendUrl), source: AGENT_STATUS_FILE };
  }
  const env = process.env.VULTRO_URL;
  if (env) return { url: trimSlash(env), source: "VULTRO_URL" };
  return undefined;
}

/** Walks up from the start directory for an "active" status file (ready, not stopped, pid alive). */
export function findActiveAgentStatus(cwd: string): AgentStatusRecord | undefined {
  let current = resolve(cwd);
  while (true) {
    const status = readActiveStatus(current);
    if (status) return status;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function readActiveStatus(projectRoot: string): AgentStatusRecord | undefined {
  const filePath = join(projectRoot, AGENT_STATUS_FILE);
  if (!existsSync(filePath)) return undefined;
  let record: AgentStatusRecord;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as AgentStatusRecord;
    if (
      parsed.ready !== true ||
      parsed.stopped === true ||
      typeof parsed.backendUrl !== "string" ||
      parsed.backendUrl.length === 0
    ) {
      return undefined;
    }
    // Liveness check on the pid: a dev server that crashed leaves a stale file
    // with stopped:false, and trusting its contents alone would misreport it as
    // active (the same defense concave mcp uses).
    if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
      return undefined;
    }
    record = { backendUrl: parsed.backendUrl, pid: parsed.pid };
  } catch {
    return undefined;
  }
  return record;
}

/** `process.kill(pid, 0)` only probes liveness; EPERM counts as alive (exists, no permission). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Credential headers sent when calling the backend. */
function authHeaders(): Record<string, string> {
  const token = process.env.VULTRO_ADMIN_TOKEN;
  return token ? { Authorization: `Convex ${token}` } : {};
}

/** A backend function (from `_system/frontend/modules:listForAllComponents`). */
export interface McpFunction {
  /** Display path: `module:export` for root components, `component:module:export` for component functions. */
  path: string;
  /** Function path used for the actual call (`module:export`). */
  callPath: string;
  /** Component path; undefined for root components. */
  componentPath?: string;
  /** `query` / `mutation` / `action` / `httpAction`。 */
  type: string;
  visibility: "public" | "internal";
}

interface ModuleListEntry {
  module: string;
  functions: Array<{ name: string; udfType: string; visibility: { kind: string } }>;
}

/**
 * Fetches the backend function list (cached).
 *
 * `listForAllComponents` returns `[[component | null, [file, {functions}]], ...]`:
 * the key is null for root components and the component path for children.
 */
export async function loadFunctions(
  state: McpState,
  backendUrl: string,
): Promise<McpFunction[]> {
  const cached = state.specCache.get("");
  if (cached && Date.now() - cached.fetchedAt < SPEC_TTL_MS) return cached.functions;

  const raw = (await postQuery(
    backendUrl,
    "_system/frontend/modules:listForAllComponents",
    {},
  )) as Array<[string | null, unknown]> | undefined;
  const functions: McpFunction[] = [];
  for (const [component, list] of raw ?? []) {
    const entries = (Array.isArray(list) ? list : []) as Array<
      [string, { functions: ModuleListEntry["functions"] }]
    >;
    for (const [file, entry] of entries) {
      // The module key is `messages.js`; function paths use `messages:list`.
      const module = String(file).replace(/\.js$/, "");
      for (const fn of entry.functions) {
        const callPath = `${module}:${fn.name}`;
        functions.push({
          path: component ? `${component}:${callPath}` : callPath,
          callPath,
          componentPath: component ?? undefined,
          type: fn.udfType.toLowerCase(),
          visibility: fn.visibility.kind === "public" ? "public" : "internal",
        });
      }
    }
  }
  state.specCache.set("", { fetchedAt: Date.now(), functions });
  return functions;
}

/** MCP policy error; mapped to a tool result with `isError: true`. */
export class McpPolicyError extends Error {}

/** Verifies the target function satisfies the MCP policy (exists / kind / internal / allowlist). */
export async function resolveFunction(
  state: McpState,
  backendUrl: string,
  name: string,
  kind: "query" | "mutation" | "action",
): Promise<McpFunction> {
  const functions = await loadFunctions(state, backendUrl);
  const target = name.trim();
  const spec = functions.find((fn) => fn.path === target);
  if (!spec) {
    const suggestions = functions
      .filter((fn) => fn.type === kind)
      .slice(0, 8)
      .map((fn) => fn.path);
    const hint =
      suggestions.length > 0
        ? ` Available ${kind} functions: ${suggestions.join(", ")}.`
        : "";
    throw new McpPolicyError(
      `Unknown function "${name}". Use the function_spec tool to list callable functions.${hint}`,
    );
  }
  if (spec.type !== kind) {
    const toolFor: Record<string, string> = {
      query: "run_query",
      mutation: "run_mutation",
      action: "run_action",
      httpaction: "HTTP request",
    };
    const writeNote =
      (spec.type === "mutation" || spec.type === "action") && !state.options.writes
        ? ` Write tools are disabled; restart with \`vultro mcp --writes\` to use ${toolFor[spec.type]}.`
        : "";
    throw new McpPolicyError(
      `"${name}" is a ${spec.type}, not a ${kind}. Use ${toolFor[spec.type]} instead.${writeNote}`,
    );
  }
  if (spec.visibility === "internal" && !state.options.allowInternal) {
    throw new McpPolicyError(
      `"${name}" is an internal function and is hidden by default. Restart with \`vultro mcp --allow-internal\` to expose it.`,
    );
  }
  if (
    state.options.allow.length > 0 &&
    !matchesAllowlist(spec.path, state.options.allow)
  ) {
    throw new McpPolicyError(
      `"${name}" is not in the MCP allowlist (${state.options.allow.join(", ")}).`,
    );
  }
  return spec;
}

/** Allowlist matching: `*` wildcards (`messages:*` matches `messages:list`), anything else is a prefix match. */
export function matchesAllowlist(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern === "*" || pattern === path) return true;
    if (pattern.endsWith(":*")) return path.startsWith(pattern.slice(0, -1));
    if (pattern.endsWith(":")) return path.startsWith(pattern);
    if (!pattern.includes("*")) return path.startsWith(pattern);
    const escaped = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${escaped}$`).test(path);
  });
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

/** Executes a backend function (`/api/query` / `/api/mutation` / `/api/action`). */
export async function executeFunction(
  backendUrl: string,
  kind: "query" | "mutation" | "action",
  path: string,
  args: Record<string, unknown> | undefined,
  componentPath?: string,
): Promise<unknown> {
  const response = await fetch(`${backendUrl}/api/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      path,
      args: args ?? {},
      ...(componentPath ? { componentPath } : {}),
    }),
  });
  const payload = (await response.json().catch(() => undefined)) as
    { status?: string; value?: unknown; errorMessage?: string } | undefined;
  if (!response.ok || payload?.status === "error") {
    throw new Error(
      payload?.errorMessage ?? `Backend returned ${response.status} (${kind} ${path})`,
    );
  }
  return payload?.value;
}

/** Calls a system UDF (`_system/frontend/*`). */
export async function postQuery(
  backendUrl: string,
  path: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(`${backendUrl}/api/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ path, args }),
  });
  const payload = (await response.json().catch(() => undefined)) as
    { status?: string; value?: unknown; errorMessage?: string } | undefined;
  if (!response.ok || payload?.status === "error") {
    throw new Error(
      payload?.errorMessage ?? `Backend returned ${response.status} (${path})`,
    );
  }
  return payload?.value;
}

/** Fetches function execution logs (the dashboard's app_metrics endpoint, admin-gated). */
async function fetchLogs(
  backendUrl: string,
  limit: number,
): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(
    `${backendUrl}/api/app_metrics/stream_function_logs?cursor=0`,
    { headers: authHeaders() },
  );
  if (!response.ok) {
    throw new Error(`Backend returned ${response.status} (stream_function_logs)`);
  }
  const payload = (await response.json()) as {
    entries?: Array<Record<string, unknown>>;
  };
  // The endpoint returns entries oldest-first; the list given to the agent is
  // newest-first.
  return (payload.entries ?? []).slice(-limit).reverse();
}

// ---------------------------------------------------------------------------
// Tool registration (SDK)
// ---------------------------------------------------------------------------

/** Uniform return body for tool callbacks; payload is JSON text so agents can read it. */
function ok(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

/** Failure result; always carries an `error` field for agents to parse. */
function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return ok({ ok: false, error: message }, true);
}

/**
 * Creates the MCP server and registers every tool.
 *
 * Protocol details (handshake / version negotiation / tools/list / ping) are
 * handled by the SDK; this only supplies tool callbacks. Policy errors
 * (McpPolicyError) and backend errors both become `isError: true` tool results
 * — MCP expects tool-level failures not to raise protocol errors so the agent
 * can read the error text.
 */
export function createMcpServer(state: McpState, version: string): McpServer {
  const server = new McpServer(
    { name: "vultro", version },
    { capabilities: { tools: {} } },
  );
  const options = state.options;

  const requireBackendUrl = (): string => {
    const resolution = resolveBackendUrl(options);
    if (!resolution) {
      throw new McpPolicyError(
        "No running Vultro dev server found. Start one with `vultro dev` (the status file .vultro/agent/status.json must have ready:true), or pass --url / --port.",
      );
    }
    return resolution.url;
  };

  server.registerTool(
    "status",
    {
      description:
        "Check whether the Vultro backend is reachable and report its URL. Call this first when another tool reports a connection error; start the backend with `vultro dev` if it is not running.",
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const response = await fetch(`${backendUrl}/health`);
        return ok({
          ok: response.ok,
          url: backendUrl,
          reachable: response.ok,
        });
      } catch (error) {
        if (!(error instanceof McpPolicyError)) throw error;
        return ok(
          {
            ok: false,
            reachable: false,
            error: error.message,
            hint: "Start the backend with `vultro dev`, or pass --url / --port to `vultro mcp`.",
          },
          true,
        );
      }
    },
  );

  server.registerTool(
    "run_query",
    {
      description: `Run a Convex query (read-only) on the dev deployment and return the result. Use module:export paths such as \`messages:list\`. ${
        options.writes
          ? "Use run_mutation/run_action for mutations and actions."
          : "Write tools are disabled (enable with vultro mcp --writes)."
      }`,
      inputSchema: {
        name: z.string().describe("Function path, e.g. messages:list"),
        args: z
          .optional(z.record(z.string(), z.unknown()))
          .describe("Function arguments (JSON object, default {})"),
        componentPath: z
          .optional(z.string())
          .describe("Component path for component functions (optional)"),
      },
    },
    async ({ name, args, componentPath }) => {
      try {
        const backendUrl = requireBackendUrl();
        // The component function's componentPath comes from the resolved spec;
        // an explicit value from the caller wins.
        const spec = await resolveFunction(state, backendUrl, name, "query");
        const value = await executeFunction(
          backendUrl,
          "query",
          spec.callPath,
          args,
          componentPath ?? spec.componentPath,
        );
        return ok({ ok: true, value: value === undefined ? null : value });
      } catch (error) {
        return fail(error);
      }
    },
  );

  if (options.writes) {
    for (const [toolName, kind] of [
      ["run_mutation", "mutation"],
      ["run_action", "action"],
    ] as const) {
      server.registerTool(
        toolName,
        {
          description: `Run a Convex ${kind} (${kind === "action" ? "may write data or call external services" : "writes data"}) on the dev deployment. Only available when write tools are enabled (vultro mcp --writes).`,
          inputSchema: {
            name: z.string().describe("Function path, e.g. messages:send"),
            args: z
              .optional(z.record(z.string(), z.unknown()))
              .describe("Function arguments (JSON object, default {})"),
            componentPath: z
              .optional(z.string())
              .describe("Component path for component functions (optional)"),
          },
        },
        async ({ name, args, componentPath }) => {
          try {
            const backendUrl = requireBackendUrl();
            const spec = await resolveFunction(state, backendUrl, name, kind);
            const value = await executeFunction(
              backendUrl,
              kind,
              spec.callPath,
              args,
              componentPath ?? spec.componentPath,
            );
            return ok({ ok: true, value: value === undefined ? null : value });
          } catch (error) {
            return fail(error);
          }
        },
      );
    }
  }

  server.registerTool(
    "list_tables",
    {
      description:
        "List all tables in the dev deployment database (schema table names).",
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const mapping = (await postQuery(
          backendUrl,
          "_system/frontend/getTableMapping:default",
          {},
        )) as Record<string, string> | undefined;
        const tables = Object.values(mapping ?? {}).sort();
        return ok({ ok: true, tables });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "table_data",
    {
      description: "Read documents from a table with pagination.",
      inputSchema: {
        table: z.string().describe("Table name"),
        limit: z
          .optional(z.number().int().min(1).max(200))
          .describe("Documents per page (default 10, max 200)"),
        cursor: z
          .optional(z.string())
          .describe("continueCursor from the previous page; omit for the first page"),
      },
    },
    async ({ table, limit, cursor }) => {
      try {
        const backendUrl = requireBackendUrl();
        const data = (await postQuery(
          backendUrl,
          "_system/frontend/paginatedTableDocuments:default",
          {
            table,
            paginationOpts: {
              numItems: Math.max(1, Math.min(Number(limit ?? 10), 200)),
              cursor: cursor ?? "0",
            },
          },
        )) as
          { page?: unknown[]; isDone?: boolean; continueCursor?: string } | undefined;
        return ok({
          ok: true,
          table,
          documents: data?.page ?? [],
          isDone: data?.isDone ?? true,
          continueCursor: data?.continueCursor ?? "",
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "function_spec",
    {
      description:
        "List the deployment function API: path and visibility of every query/mutation/action. Use it to discover callable functions.",
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const functions = await loadFunctions(state, backendUrl);
        return ok({
          ok: true,
          functions: functions.map((fn) => ({
            path: fn.path,
            type: fn.type,
            visibility: fn.visibility,
            callable: fn.visibility === "public" || options.allowInternal,
          })),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "schema",
    {
      description:
        "Return the schema declared by the dev deployment: fields, indexes, searchIndex and vectorIndex for each table.",
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const schema = (await postQuery(
          backendUrl,
          "_system/frontend/getSchemas:default",
          {},
        )) as { active?: string } | undefined;
        let parsed: unknown = schema?.active;
        try {
          parsed = schema?.active ? JSON.parse(schema.active) : parsed;
        } catch {
          // Return the raw value when active is not valid JSON.
        }
        return ok({ ok: true, schema: parsed });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "logs",
    {
      description:
        "Fetch recent function execution logs (newest first): function name, type, duration, console output and errors. Useful for debugging failed functions.",
      inputSchema: {
        limit: z
          .optional(z.number().int().min(1).max(500))
          .describe("Maximum number of entries (default 50)"),
      },
    },
    async ({ limit }) => {
      try {
        const backendUrl = requireBackendUrl();
        const count = Math.max(1, Math.min(Number(limit ?? 50), 500));
        const response = await fetch(
          `${backendUrl}/api/app_metrics/stream_function_logs?cursor=0`,
          { headers: authHeaders() },
        );
        if (!response.ok) {
          throw new Error(`Backend returned ${response.status} (stream_function_logs)`);
        }
        const payload = (await response.json()) as {
          entries?: Array<Record<string, unknown>>;
        };
        // The endpoint returns entries oldest-first; the list given to the
        // agent is newest-first.
        const entries = (payload.entries ?? []).slice(-count).reverse();
        return ok({ ok: true, entries });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "scheduled_functions",
    {
      description:
        "List scheduled jobs and cron jobs: status, scheduled time and latest run result.",
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const [jobs, crons] = await Promise.all([
          postQuery(backendUrl, "_system/frontend/paginatedScheduledJobs:default", {}),
          postQuery(backendUrl, "_system/frontend/listCronJobs:default", {}),
        ]);
        return ok({ ok: true, scheduled: jobs ?? [], crons: crons ?? [] });
      } catch (error) {
        return fail(error);
      }
    },
  );

  return server;
}

/**
 * `vultro mcp` entry: keeps the MCP server on stdin/stdout until the peer
 * closes.
 *
 * The banner goes to **stderr**: stdio is the MCP protocol channel, and any
 * extra stdout output would break the agent harness's JSON parsing.
 */
export async function runMcp(options: McpOptions, version: string): Promise<number> {
  const state = createMcpState(options);
  const server = createMcpServer(state, version);
  const resolution = resolveBackendUrl(options);
  const backend = resolution
    ? `${resolution.url} (from ${resolution.source})`
    : "no running dev server found (start `vultro dev` or pass --url / --port)";
  process.stderr.write(
    `vultro mcp: serving Vultro backend tools over stdio (backend: ${backend}, ${
      options.writes
        ? "write tools enabled"
        : "read-only (--writes enables mutation/action)"
    })\n`,
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // The peer triggers shutdown: the process exits once the transport closes.
  await new Promise<void>((resolveDone) => {
    const check = setInterval(() => {
      if (!server.isConnected()) {
        clearInterval(check);
        resolveDone();
      }
    }, 250);
    // Must not keep the process alive.
    (check as unknown as { unref?: () => void }).unref?.();
  });
  return 0;
}
