import { existsSync, readFileSync } from "node:fs";
import { localize } from "./i18n.ts";
import { dirname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { CliOptions } from "./args.ts";

/**
 * ============================================================================
 * `vultro mcp`：把后端作为 MCP server 暴露在 stdio 上
 * ============================================================================
 *
 * 与 `concave mcp` 的定位一致：一个常驻的「翻译层」，把 agent 工具调用翻译成
 * 对**正在运行的 dev server** 的 HTTP 调用。它不启动 dev server、不连数据库，
 * 只通过 `@vultro/vite-plugin` 写出的 `.vultro/agent/status.json` 发现后端。
 *
 * 协议层使用官方 `@modelcontextprotocol/sdk`：`McpServer` + `StdioServerTransport`
 * 负责协议握手、版本协商、`tools/list` / `tools/call` 分发与 `ping`，这里只
 * 注册工具和实现策略。
 *
 * 安全模型（与 concave mcp 对齐）：
 * - 默认只读：`run_query` 始终可用；`run_mutation` / `run_action` 需要
 *   `--writes` 或 `VULTRO_MCP_ALLOW_WRITES=1`；
 * - internal 函数默认拒绝（`--allow-internal` 解锁；远程目标还需要 admin key）；
 * - `--allow "messages:*"` 白名单（glob / 前缀）；
 * - 调用凭据取 `VULTRO_ADMIN_TOKEN`，以 `Authorization: Convex <key>` 发送；
 *   本机 dev server 无需凭据（平台层按真实连接来源放行）。
 */

/** 状态文件相对项目根的位置（与 `@vultro/vite-plugin` 的写入方一致）。 */
const AGENT_STATUS_FILE = join(".vultro", "agent", "status.json");

/** `run_*` 工具名 → 后端函数类型。 */
const KIND_BY_TOOL = {
  run_query: "query",
  run_mutation: "mutation",
  run_action: "action",
} as const;

/** 函数清单缓存 TTL；dev server 的函数集在 codegen 后才会变化。 */
const SPEC_TTL_MS = 30_000;

/** MCP server 的运行期选项。 */
export interface McpOptions {
  /** `--port <n>`：dev server 端口。 */
  port?: number;
  /** `--url <url>`：后端地址（含前缀），覆盖 `--port`。 */
  url?: string;
  /** 是否暴露写工具。 */
  writes: boolean;
  /** 是否允许调用 internal 函数。 */
  allowInternal: boolean;
  /** 函数路径白名单（glob / 前缀）；空数组表示不限制。 */
  allow: string[];
  /** 状态文件发现的起始目录。 */
  cwd: string;
}

/** 从 CliOptions 提取 MCP 选项。 */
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

/** 运行期可变状态（函数清单缓存等）。 */
export interface McpState {
  options: McpOptions;
  specCache: Map<string, { fetchedAt: number; functions: McpFunction[] }>;
}

export function createMcpState(options: McpOptions): McpState {
  return { options, specCache: new Map() };
}

/** `status.json` 中与我们相关的字段（解析校验后的形状）。 */
interface AgentStatusRecord {
  backendUrl?: string;
  ready?: unknown;
  stopped?: unknown;
  pid?: unknown;
}

/**
 * 解析后端地址；解析不到时返回 undefined 并给出已尝试的来源，
 * 让 `status` 工具能把原因告诉 agent，而不是静默打错端口。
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

/** 从起始目录向上查找「活跃」的状态文件（ready 且未 stopped 且 pid 存活）。 */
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
    // pid 存活校验：异常退出的 dev server 会留下 stopped:false 的陈旧文件，
    // 只看内容会误判为活跃（concave mcp 的同款防御）。
    if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
      return undefined;
    }
    record = { backendUrl: parsed.backendUrl, pid: parsed.pid };
  } catch {
    return undefined;
  }
  return record;
}

/** `process.kill(pid, 0)` 只做存活探测；EPERM 视为存活（无权限但存在）。 */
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

/** 调用后端时携带的凭据头。 */
function authHeaders(): Record<string, string> {
  const token = process.env.VULTRO_ADMIN_TOKEN;
  return token ? { Authorization: `Convex ${token}` } : {};
}

/** 一个后端函数（来自 `_system/frontend/modules:listForAllComponents`）。 */
export interface McpFunction {
  /** 展示路径：根组件 `module:export`，组件函数 `component:module:export`。 */
  path: string;
  /** 实际调用用的函数路径（`module:export`）。 */
  callPath: string;
  /** 组件路径；根组件为 undefined。 */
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
 * 拉取（带缓存）后端函数清单。
 *
 * `listForAllComponents` 返回 `[[component | null, [file, {functions}]], ...]`：
 * 根组件的 key 是 null，子组件的 key 是组件路径。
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
      // module 键是 `messages.js`；函数路径用 `messages:list` 形式。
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

/** MCP 策略错误；映射为 `isError: true` 的工具结果。 */
export class McpPolicyError extends Error {}

/** 校验目标函数满足 MCP 策略（存在 / 类型 / internal / 白名单）。 */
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
        ? localize(
            ` Available ${kind} functions: ${suggestions.join(", ")}.`,
            ` 可用的 ${kind} 函数：${suggestions.join(", ")}。`,
          )
        : "";
    throw new McpPolicyError(
      localize(
        `Unknown function "${name}". Use the function_spec tool to list callable functions.${hint}`,
        `未知函数 "${name}"。先用 function_spec 工具列出可调用函数。${hint}`,
      ),
    );
  }
  if (spec.type !== kind) {
    const toolFor: Record<string, string> = {
      query: "run_query",
      mutation: "run_mutation",
      action: "run_action",
      httpaction: localize("HTTP request", "HTTP 请求"),
    };
    const writeNote =
      (spec.type === "mutation" || spec.type === "action") && !state.options.writes
        ? localize(
            ` Write tools are disabled; restart with \`vultro mcp --writes\` to use ${toolFor[spec.type]}.`,
            ` 写工具未开启；用 \`vultro mcp --writes\` 重启以获得 ${toolFor[spec.type]}。`,
          )
        : "";
    throw new McpPolicyError(
      localize(
        `"${name}" is a ${spec.type}, not a ${kind}. Use ${toolFor[spec.type]} instead.${writeNote}`,
        `"${name}" 是 ${spec.type}，不是 ${kind}。请改用 ${toolFor[spec.type]}。${writeNote}`,
      ),
    );
  }
  if (spec.visibility === "internal" && !state.options.allowInternal) {
    throw new McpPolicyError(
      localize(
        `"${name}" is an internal function and is hidden by default. Restart with \`vultro mcp --allow-internal\` to expose it.`,
        `"${name}" 是 internal 函数，MCP 默认不暴露。用 \`vultro mcp --allow-internal\` 重启以放开。`,
      ),
    );
  }
  if (
    state.options.allow.length > 0 &&
    !matchesAllowlist(spec.path, state.options.allow)
  ) {
    throw new McpPolicyError(
      localize(
        `"${name}" is not in the MCP allowlist (${state.options.allow.join(", ")}).`,
        `"${name}" 不在 MCP 白名单内（${state.options.allow.join(", ")}）。`,
      ),
    );
  }
  return spec;
}

/** 白名单匹配：`*` 通配（`messages:*` 匹配 `messages:list`），其余为前缀匹配。 */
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
// HTTP 客户端
// ---------------------------------------------------------------------------

/** 执行一个后端函数（`/api/query` / `/api/mutation` / `/api/action`）。 */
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
      payload?.errorMessage ??
        localize(
          `Backend returned ${response.status} (${kind} ${path})`,
          `后端返回 ${response.status}（${kind} ${path}）`,
        ),
    );
  }
  return payload?.value;
}

/** 调用系统 UDF（`_system/frontend/*`）。 */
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
      payload?.errorMessage ??
        localize(
          `Backend returned ${response.status} (${path})`,
          `后端返回 ${response.status}（${path}）`,
        ),
    );
  }
  return payload?.value;
}

/** 拉取函数执行日志（dashboard 的 app_metrics 入口，admin-gated）。 */
async function fetchLogs(
  backendUrl: string,
  limit: number,
): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(
    `${backendUrl}/api/app_metrics/stream_function_logs?cursor=0`,
    { headers: authHeaders() },
  );
  if (!response.ok) {
    throw new Error(
      localize(
        `Backend returned ${response.status} (stream_function_logs)`,
        `后端返回 ${response.status}（stream_function_logs）`,
      ),
    );
  }
  const payload = (await response.json()) as {
    entries?: Array<Record<string, unknown>>;
  };
  // 接口按时间升序返回；给 agent 的列表保持「最新在前」。
  return (payload.entries ?? []).slice(-limit).reverse();
}

// ---------------------------------------------------------------------------
// 工具注册（SDK）
// ---------------------------------------------------------------------------

/** 工具回调的统一返回体；payload 以 JSON 文本返回，便于 agent 读取。 */
function ok(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

/** 失败结果；统一带 `error` 字段，便于 agent 解析。 */
function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return ok({ ok: false, error: message }, true);
}

/**
 * 创建 MCP server 并注册全部工具。
 *
 * 协议细节（握手 / 版本协商 / tools/list / ping）由 SDK 处理；这里只提供
 * 工具回调。策略错误（McpPolicyError）与后端错误都转成 `isError: true` 的
 * 工具结果——MCP 约定工具级失败不抛协议错误，让 agent 能读到错误文本。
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
        localize(
          "No running Vultro dev server found. Start one with `vultro dev` (the status file .vultro/agent/status.json must have ready:true), or pass --url / --port.",
          "没有发现运行中的 Vultro dev server。请先 `vultro dev` 启动（状态文件 .vultro/agent/status.json 需要 ready:true），或用 --url / --port 指定后端。",
        ),
      );
    }
    return resolution.url;
  };

  server.registerTool(
    "status",
    {
      description: localize(
        "Check whether the Vultro backend is reachable and report its URL. Call this first when another tool reports a connection error; start the backend with `vultro dev` if it is not running.",
        "检查 Vultro 后端是否可达并报告地址。其他工具报连接错误时先调用它；后端没起就先 `vultro dev`。",
      ),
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
            hint: localize(
              "Start the backend with `vultro dev`, or pass --url / --port to `vultro mcp`.",
              "先用 `vultro dev` 启动后端，或给 `vultro mcp` 传 --url / --port。",
            ),
          },
          true,
        );
      }
    },
  );

  server.registerTool(
    "run_query",
    {
      description: localize(
        `Run a Convex query (read-only) on the dev deployment and return the result. Use module:export paths such as \`messages:list\`. ${
          options.writes
            ? "Use run_mutation/run_action for mutations and actions."
            : "Write tools are disabled (enable with vultro mcp --writes)."
        }`,
        `在 dev 部署上执行 Convex query（只读）并返回结果。函数名用 module:export 形式，例如 \`messages:list\`。${
          options.writes
            ? "mutation/action 用 run_mutation/run_action。"
            : "写工具未开启（用 vultro mcp --writes 开启）。"
        }`,
      ),
      inputSchema: {
        name: z
          .string()
          .describe(
            localize(
              "Function path, e.g. messages:list",
              "函数路径，例如 messages:list",
            ),
          ),
        args: z
          .optional(z.record(z.string(), z.unknown()))
          .describe(
            localize(
              "Function arguments (JSON object, default {})",
              "函数参数（JSON 对象，默认 {}）",
            ),
          ),
        componentPath: z
          .optional(z.string())
          .describe(
            localize(
              "Component path for component functions (optional)",
              "组件函数的组件路径（可选）",
            ),
          ),
      },
    },
    async ({ name, args, componentPath }) => {
      try {
        const backendUrl = requireBackendUrl();
        // 组件函数的 componentPath 来自解析出的 spec；用户显式传的优先。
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
          description: localize(
            `Run a Convex ${kind} (${kind === "action" ? "may write data or call external services" : "writes data"}) on the dev deployment. Only available when write tools are enabled (vultro mcp --writes).`,
            `在 dev 部署上执行 Convex ${kind}（${
              kind === "action" ? "可能写数据或调用外部服务" : "写数据"
            }）并返回结果。仅在开启写工具时可用（vultro mcp --writes）。`,
          ),
          inputSchema: {
            name: z
              .string()
              .describe(
                localize(
                  "Function path, e.g. messages:send",
                  "函数路径，例如 messages:send",
                ),
              ),
            args: z
              .optional(z.record(z.string(), z.unknown()))
              .describe(
                localize(
                  "Function arguments (JSON object, default {})",
                  "函数参数（JSON 对象，默认 {}）",
                ),
              ),
            componentPath: z
              .optional(z.string())
              .describe(
                localize(
                  "Component path for component functions (optional)",
                  "组件函数的组件路径（可选）",
                ),
              ),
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
      description: localize(
        "List all tables in the dev deployment database (schema table names).",
        "列出 dev 部署数据库中的所有表（schema 内的表名）。",
      ),
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const mapping = (await postQuery(
          backendUrl,
          "_system/frontend/getTableMapping",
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
      description: localize(
        "Read documents from a table with pagination.",
        "分页读取一张表的文档。",
      ),
      inputSchema: {
        table: z.string().describe(localize("Table name", "表名")),
        limit: z
          .optional(z.number().int().min(1).max(200))
          .describe(
            localize(
              "Documents per page (default 10, max 200)",
              "每页文档数（默认 10，最大 200）",
            ),
          ),
        cursor: z
          .optional(z.string())
          .describe(
            localize(
              "continueCursor from the previous page; omit for the first page",
              "上一页响应里的 continueCursor；首页省略",
            ),
          ),
      },
    },
    async ({ table, limit, cursor }) => {
      try {
        const backendUrl = requireBackendUrl();
        const data = (await postQuery(
          backendUrl,
          "_system/frontend/paginatedTableDocuments",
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
      description: localize(
        "List the deployment function API: path and visibility of every query/mutation/action. Use it to discover callable functions.",
        "列出部署的函数 API：每个 query/mutation/action 的路径与可见性。用于发现可调用函数。",
      ),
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
      description: localize(
        "Return the schema declared by the dev deployment: fields, indexes, searchIndex and vectorIndex for each table.",
        "返回 dev 部署声明的 schema：每张表的字段、索引、searchIndex 与 vectorIndex。",
      ),
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const schema = (await postQuery(
          backendUrl,
          "_system/frontend/getSchemas",
          {},
        )) as { active?: string } | undefined;
        let parsed: unknown = schema?.active;
        try {
          parsed = schema?.active ? JSON.parse(schema.active) : parsed;
        } catch {
          // active 不是合法 JSON 时原样返回。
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
      description: localize(
        "Fetch recent function execution logs (newest first): function name, type, duration, console output and errors. Useful for debugging failed functions.",
        "拉取最近的函数执行日志（最新在前）：函数名、类型、耗时、console 输出与错误。用于调试失败的函数。",
      ),
      inputSchema: {
        limit: z
          .optional(z.number().int().min(1).max(500))
          .describe(
            localize(
              "Maximum number of entries (default 50)",
              "最多返回条数（默认 50）",
            ),
          ),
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
          throw new Error(
            localize(
              `Backend returned ${response.status} (stream_function_logs)`,
              `后端返回 ${response.status}（stream_function_logs）`,
            ),
          );
        }
        const payload = (await response.json()) as {
          entries?: Array<Record<string, unknown>>;
        };
        // 接口按时间升序返回；给 agent 的列表保持「最新在前」。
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
      description: localize(
        "List scheduled jobs and cron jobs: status, scheduled time and latest run result.",
        "列出定时任务（scheduled jobs）与 cron：状态、计划时间、最近一次运行结果。",
      ),
    },
    async () => {
      try {
        const backendUrl = requireBackendUrl();
        const [jobs, crons] = await Promise.all([
          postQuery(backendUrl, "_system/frontend/paginatedScheduledJobs", {}),
          postQuery(backendUrl, "_system/frontend/listCronJobs", {}),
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
 * `vultro mcp` 入口：把 MCP server 挂在 stdin/stdout 上常驻，直到对端关闭。
 *
 * 横幅信息走 **stderr**：stdio 是 MCP 协议通道，任何多余的 stdout 输出都会
 * 破坏 agent harness 的 JSON 解析。
 */
export async function runMcp(options: McpOptions, version: string): Promise<number> {
  const state = createMcpState(options);
  const server = createMcpServer(state, version);
  const resolution = resolveBackendUrl(options);
  const backend = resolution
    ? localize(
        `${resolution.url} (from ${resolution.source})`,
        `${resolution.url}（来自 ${resolution.source}）`,
      )
    : localize(
        "no running dev server found (start `vultro dev` or pass --url / --port)",
        "未发现运行中的 dev server（启动 `vultro dev` 或传 --url / --port）",
      );
  process.stderr.write(
    localize(
      `vultro mcp: serving Vultro backend tools over stdio (backend: ${backend}, ${
        options.writes
          ? "write tools enabled"
          : "read-only (--writes enables mutation/action)"
      })\n`,
      `vultro mcp: 通过 stdio 提供 Vultro 后端工具（后端: ${backend}，${
        options.writes ? "已开启写工具" : "只读（--writes 开启 mutation/action）"
      }）\n`,
    ),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // MCP 的关闭由对端触发：transport onclose 后进程自然退出。
  await new Promise<void>((resolveDone) => {
    const check = setInterval(() => {
      if (!server.isConnected()) {
        clearInterval(check);
        resolveDone();
      }
    }, 250);
    // 不阻止进程退出。
    (check as unknown as { unref?: () => void }).unref?.();
  });
  return 0;
}
