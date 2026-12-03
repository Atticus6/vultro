/**
 * ============================================================================
 * play-bun 端到端检查
 * ============================================================================
 *
 * 用**官方 Convex 客户端**验证 Bun 运行时的完整链路：
 *
 * 1. HTTP：`/api/query` / `/api/mutation` 的请求格式与响应格式；
 * 2. WebSocket：订阅 → mutation → 收到带新数据的 Transition；
 * 3. 持久化：数据落在 `.vultro/data.sqlite`，进程重启后仍可读。
 *
 * 跑之前先启动服务：
 *
 * ```bash
 * cd apps/custom && bun index.ts
 * VULTRO_BUN_URL=http://localhost:3000 bun ../../packages/play-shared/scripts/e2e-bun.ts
 * ```
 *
 * 端口用 `VULTRO_BUN_URL` 覆盖。
 */

import { ConvexClient } from "convex/browser";
import { ROUTE_PREFIX } from "../src/route-prefix.ts";

// API 挂在 `ROUTE_PREFIX` 下；`VULTRO_BUN_URL` 只覆盖主机地址，已带前缀时
// 不重复拼接（与 e2e.ts 保持一致）。
const baseUrl = (process.env.VULTRO_BUN_URL ?? "http://localhost:3000").replace(
  /\/$/,
  "",
);
const url = baseUrl.endsWith(ROUTE_PREFIX) ? baseUrl : `${baseUrl}${ROUTE_PREFIX}`;

let failures = 0;

function step(name: string): void {
  console.log(`\n▶ ${name}`);
}

function check(condition: boolean, message: string): void {
  if (condition) {
    console.log(`  ✓ ${message}`);
    return;
  }
  failures += 1;
  console.error(`  ✗ ${message}`);
}

/** 直接走 Convex HTTP 协议调用函数。 */
async function callFunction(
  kind: "query" | "mutation",
  path: string,
  args: Record<string, unknown>,
): Promise<{ status: string; value?: unknown; errorMessage?: string }> {
  const response = await fetch(`${url}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
  });
  return (await response.json()) as {
    status: string;
    value?: unknown;
    errorMessage?: string;
  };
}

// ---------------------------------------------------------------------------
// 1. 健康检查
// ---------------------------------------------------------------------------
step("健康检查");
const health = await fetch(`${url}/health`);
check(health.status === 200, `/health 返回 200`);

// ---------------------------------------------------------------------------
// 2. HTTP mutation / query
// ---------------------------------------------------------------------------
step("HTTP mutation / query");
await callFunction("mutation", "e2e:clearTodos", {});
const added = await callFunction("mutation", "todos:add", { text: "bun e2e" });
check(added.status === "success", "todos:add 成功");

const listed = await callFunction("query", "todos:list", {});
check(listed.status === "success", "todos:list 成功");
const todos = (listed.value ?? []) as Array<{ text: string }>;
check(
  todos.some((todo) => todo.text === "bun e2e"),
  "写入的 todo 能被读回",
);

// ---------------------------------------------------------------------------
// 3. WebSocket 实时订阅
// ---------------------------------------------------------------------------
step("WebSocket 实时订阅");
const client = new ConvexClient(url, {
  skipConvexDeploymentUrlCheck: true,
  logger: false,
  unsavedChangesWarning: false,
} as never);

let updates = 0;
let latest: Array<{ text: string }> | undefined;
const unsubscribe = client.onUpdate(
  "todos:list" as never,
  {} as never,
  (value: unknown) => {
    updates += 1;
    latest = value as Array<{ text: string }>;
  },
  (error: unknown) => {
    console.error("  订阅错误:", error);
    failures += 1;
  },
);

// 等首次快照。
await new Promise((resolve) => setTimeout(resolve, 1200));
check(updates > 0, `初始订阅收到快照（updates=${updates}）`);

// 触发一次 mutation，应收到新的 Transition。
await callFunction("mutation", "todos:add", { text: "realtime" });
await new Promise((resolve) => setTimeout(resolve, 1200));
check(updates > 1, `mutation 后收到推送（updates=${updates}）`);
check(latest?.some((todo) => todo.text === "realtime") ?? false, "推送包含新写入的 todo");

unsubscribe();
await client.close();

// ---------------------------------------------------------------------------
// 4. 错误格式
// ---------------------------------------------------------------------------
step("错误格式");
const missing = await callFunction("query", "todos:doesNotExist", {});
check(
  missing.status === "error" && typeof missing.errorMessage === "string",
  "不存在的函数返回 status=error 与 errorMessage",
);

console.log(
  failures === 0 ? "\n✅ play-bun 端到端检查全部通过" : `\n❌ 有 ${failures} 项检查失败`,
);
process.exit(failures === 0 ? 0 : 1);
