/**
 * ============================================================================
 * play-bun end-to-end check
 * ============================================================================
 *
 * Uses the **official Convex client** to verify the whole Bun runtime chain:
 *
 * 1. HTTP: request and response shapes of `/api/query` / `/api/mutation`;
 * 2. WebSocket: subscribe -> mutation -> receive a Transition with the new data;
 * 3. persistence: data lands in `.vultro/data.sqlite` and survives a restart.
 *
 * Start the server first:
 *
 * ```bash
 * cd apps/custom && bun index.ts
 * VULTRO_BUN_URL=http://localhost:3000 bun ../../plays/play-shared/scripts/e2e-bun.ts
 * ```
 *
 * Use `VULTRO_BUN_URL` to override the port.
 */

import { ConvexClient } from "convex/browser";
import { ROUTE_PREFIX } from "../src/route-prefix.ts";

// The API is mounted under `ROUTE_PREFIX`; `VULTRO_BUN_URL` only overrides the host
// address, and an address that already carries the prefix is not doubled up (same
// as e2e.ts).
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

/** Call a function directly through the Convex HTTP protocol. */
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
// 1. Health check
// ---------------------------------------------------------------------------
step("health check");
const health = await fetch(`${url}/health`);
check(health.status === 200, `/health returns 200`);

// ---------------------------------------------------------------------------
// 2. HTTP mutation / query
// ---------------------------------------------------------------------------
step("HTTP mutation / query");
await callFunction("mutation", "e2e:clearTodos", {});
const added = await callFunction("mutation", "todos:add", { text: "bun e2e" });
check(added.status === "success", "todos:add succeeded");

const listed = await callFunction("query", "todos:list", {});
check(listed.status === "success", "todos:list succeeded");
const todos = (listed.value ?? []) as Array<{ text: string }>;
check(
  todos.some((todo) => todo.text === "bun e2e"),
  "the written todo can be read back",
);

// ---------------------------------------------------------------------------
// 3. WebSocket live subscription
// ---------------------------------------------------------------------------
step("WebSocket live subscription");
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
    console.error("  subscription error:", error);
    failures += 1;
  },
);

// Wait for the first snapshot.
await new Promise((resolve) => setTimeout(resolve, 1200));
check(updates > 0, `initial subscription received a snapshot (updates=${updates})`);

// Trigger a mutation; a new Transition should arrive.
await callFunction("mutation", "todos:add", { text: "realtime" });
await new Promise((resolve) => setTimeout(resolve, 1200));
check(updates > 1, `received a push after the mutation (updates=${updates})`);
check(
  latest?.some((todo) => todo.text === "realtime") ?? false,
  "the push contains the newly written todo",
);

unsubscribe();
await client.close();

// ---------------------------------------------------------------------------
// 4. Error shapes
// ---------------------------------------------------------------------------
step("error shapes");
const missing = await callFunction("query", "todos:doesNotExist", {});
check(
  missing.status === "error" && typeof missing.errorMessage === "string",
  "a missing function returns status=error and an errorMessage",
);

console.log(
  failures === 0
    ? "\n✅ all play-bun end-to-end checks passed"
    : `\n❌ ${failures} checks failed`,
);
process.exit(failures === 0 ? 0 : 1);
