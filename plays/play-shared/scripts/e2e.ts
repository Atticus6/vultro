/**
 * End-to-end acceptance script.
 *
 * Uses the official `convex` clients (HTTP + WebSocket) against a local
 * `vite dev` and verifies:
 * 1. ConvexHttpClient can call query / mutation / action;
 * 2. ConvexClient can open a WebSocket subscription and receive live updates;
 * 3. internal functions cannot be reached through the public API;
 * 4. argument validation and server errors come back correctly.
 *
 * How to run:
 *   cd plays/play-cloudflare && bun run dev
 *   VULTRO_URL=http://localhost:8787 bun ../play-shared/scripts/e2e.ts
 */
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api, internal } from "../convex/_generated/api.js";
import { ROUTE_PREFIX } from "../src/route-prefix.ts";

// The API is mounted under `ROUTE_PREFIX` (see prefix in
// plays/play-cloudflare/vultro.config.ts). `VULTRO_URL` may override the host
// address; an address that already carries the prefix is not doubled up.
const baseUrl = (process.env.VULTRO_URL ?? "http://localhost:8787").replace(/\/$/, "");
const url = baseUrl.endsWith(ROUTE_PREFIX) ? baseUrl : `${baseUrl}${ROUTE_PREFIX}`;

/**
 * Admin key for system UDFs.
 *
 * Local development: system endpoints **allow** connections from this machine
 * (the bun/node runtime mounts directly on Vite middleware, and Cloudflare dev
 * gets a trust variable injected by the Vite plugin), so no environment variable
 * is needed.
 *
 * Non-local / production deployments must match the Worker secret
 * `VULTRO_ADMIN_TOKEN`.
 */
const adminKey = process.env.VULTRO_ADMIN_TOKEN ?? "e2e-admin-key";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timed out (${ms}ms)`)), ms);
    }),
  ]);
}

function step(message: string): void {
  console.log(`\n▶ ${message}`);
}

async function main() {
  const http = new ConvexHttpClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
  });

  step("clear the database (mutation)");
  const removed = await http.mutation(api.e2e.clear, {});
  console.log(`  deleted ${removed} old messages`);

  step("query an empty list");
  const empty = (await http.query(api.messages.list, {})) as unknown[];
  assert(Array.isArray(empty), "query should return an array");
  assert(empty.length === 0, "the list should be empty after clearing");

  step("send a mutation over HTTP");
  const firstId = await http.mutation(api.messages.send, { body: "hello-http" });
  assert(typeof firstId === "string", "mutation should return a document id");
  const afterFirst = (await http.query(api.messages.list, {})) as Array<{ body: string }>;
  assert(afterFirst.length === 1, "there should be one message");
  assert(afterFirst[0]!.body === "hello-http", "the message body should match");

  step("open a WebSocket subscription (ConvexClient)");
  const wsClient = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);

  let latest: Array<{ body: string }> = [];
  let firstReceived = false;
  const waiters: Array<() => void> = [];
  const unsubscribe = wsClient.onUpdate(
    api.messages.list,
    {},
    (messages) => {
      latest = messages as Array<{ body: string }>;
      firstReceived = true;
      for (const wake of waiters.splice(0)) wake();
    },
    (error: Error) => {
      console.error("  subscription error:", error.message);
    },
  );

  const waitFor = (
    predicate: (messages: Array<{ body: string }>) => boolean,
    label: string,
  ) =>
    withTimeout(
      new Promise<Array<{ body: string }>>((resolve) => {
        const check = () => {
          if (predicate(latest)) resolve(latest);
          else waiters.push(check);
        };
        check();
      }),
      10_000,
      label,
    );

  const initial = await waitFor(() => firstReceived, "first subscription result");
  console.log(`  initial subscription result: ${initial.length} messages`);
  assert(
    initial.some((message) => message.body === "hello-http"),
    "the first result should include the existing message",
  );

  // A second client verifies SyncDO fan-out: one commit must broadcast to every connection.
  const wsClient2 = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);
  let latest2: Array<{ body: string }> = [];
  let first2 = false;
  const waiters2: Array<() => void> = [];
  const unsubscribe2 = wsClient2.onUpdate(api.messages.list, {}, (messages) => {
    latest2 = messages as Array<{ body: string }>;
    first2 = true;
    for (const wake of waiters2.splice(0)) wake();
  });
  const waitFor2 = (
    predicate: (messages: Array<{ body: string }>) => boolean,
    label: string,
  ) =>
    withTimeout(
      new Promise<Array<{ body: string }>>((resolve) => {
        const check = () => {
          if (predicate(latest2)) resolve(latest2);
          else waiters2.push(check);
        };
        check();
      }),
      10_000,
      label,
    );
  await waitFor2(() => first2, "second client's first subscription result");
  console.log("  second client subscribed");

  step("an HTTP mutation triggers live updates over WebSocket (broadcast to both)");
  await http.mutation(api.messages.send, { body: "live-over-http" });
  const live = await waitFor(
    (messages) => messages.some((message) => message.body === "live-over-http"),
    "live update after the HTTP commit",
  );
  const live2 = await waitFor2(
    (messages) => messages.some((message) => message.body === "live-over-http"),
    "live update on the second client",
  );
  console.log(
    `  both clients got the live update: ${live.length} / ${live2.length} messages`,
  );

  step("WebSocket mutation");
  const wsId = await withTimeout(
    wsClient.mutation(api.messages.send, { body: "live-over-ws" }),
    10_000,
    "WebSocket mutation",
  );
  assert(typeof wsId === "string", "WebSocket mutation should return an id");
  const afterWs = await waitFor(
    (messages) => messages.some((message) => message.body === "live-over-ws"),
    "live update after the WebSocket mutation",
  );
  console.log(`  WebSocket mutation succeeded, ${afterWs.length} messages now`);

  step("HTTP action calling ctx.runMutation");
  const actionId = await http.action(api.e2e.sendFromAction, { body: "from-action" });
  assert(
    typeof actionId === "string",
    "action should return the id written by the mutation",
  );
  const afterAction = (await http.query(api.messages.list, {})) as Array<{
    body: string;
  }>;
  assert(
    afterAction.some((message) => message.body === "from-action"),
    "the message written by the action should appear in the query result",
  );

  step("WebSocket action");
  const wsActionId = await withTimeout(
    wsClient.action(api.e2e.sendFromAction, { body: "from-ws-action" }),
    10_000,
    "WebSocket action",
  );
  assert(typeof wsActionId === "string", "WebSocket action should return an id");
  await waitFor(
    (messages) => messages.some((message) => message.body === "from-ws-action"),
    "live update after the WebSocket action",
  );
  console.log("  WebSocket action succeeded");

  step("structured ConvexError (errorData)");
  try {
    await http.mutation(api.e2e.explode, {});
    throw new Error("explode should have failed");
  } catch (error) {
    const data = (error as { data?: { code?: string } }).data;
    assert(
      data?.code === "EXPECTED_FAILURE",
      `errorData should carry structured data, actual: ${JSON.stringify(data)}`,
    );
    console.log("  received errorData:", data);
  }

  step("the public API rejects internal functions");
  await expectReject(
    // The official client rejects internal functions at the type level too; the
    // cast bypasses types to verify the server rejects them as well.
    () => http.query(internal.e2e.secret as never, {}),
    /internal/i,
    "internal query should be rejected",
  );

  step("WebSocket cannot call an internal mutation either");
  await expectReject(
    // Internal functions are not typed for public clients; the cast bypasses types
    // to verify server behavior.
    () => wsClient.mutation(internal.e2e.seed as never, { count: 1 } as never),
    /internal/i,
    "internal mutation should be rejected",
  );

  step("argument validation error");
  await expectReject(
    () => http.mutation(api.messages.send, { body: 123 } as never),
    /expected string/i,
    "bad arguments should be rejected",
  );

  step("Todo CRUD (the same functions the React page uses)");
  await http.mutation(api.e2e.clearTodos, {});
  const todoId = await http.mutation(api.todos.add, { text: "write a todo e2e" });
  assert(typeof todoId === "string", "add should return a todo id");

  let todos = (await http.query(api.todos.list, {})) as Array<{
    _id: string;
    text: string;
    completed: boolean;
  }>;
  assert(todos.length === 1, "there should be one todo");
  assert(todos[0]!.text === "write a todo e2e", "the todo text should match");
  assert(todos[0]!.completed === false, "a new todo should be incomplete");

  await http.mutation(api.todos.toggle, { id: todoId as never });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  const afterToggle = todos[0] as { completed: boolean; text: string } | undefined;
  assert(afterToggle?.completed === true, "toggle should mark it completed");

  await http.mutation(api.todos.updateText, {
    id: todoId as never,
    text: "write a todo e2e (edited)",
  });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  const afterEdit = todos[0] as { completed: boolean; text: string } | undefined;
  assert(
    afterEdit?.text === "write a todo e2e (edited)",
    "updateText should update the text",
  );

  const secondId = await http.mutation(api.todos.add, { text: "kept todo" });
  const cleared = await http.mutation(api.todos.clearCompleted, {});
  assert(cleared === 1, `clearCompleted should delete 1 todo, actual ${cleared}`);
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  assert(
    todos.length === 1 && todos[0]!._id === secondId,
    "only the incomplete todo should remain",
  );

  await http.mutation(api.todos.remove, { id: secondId as never });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  assert(todos.length === 0, "the todo list should be empty after remove");
  console.log("  add / list / toggle / updateText / clearCompleted / remove all passed");

  step("full-text search (withSearchIndex)");
  const searched = (await http.query(api.messages.search, {
    term: "hello",
  })) as Array<{ body: string }>;
  assert(searched.length > 0, "searching hello should return messages");
  assert(
    searched.every((message) => message.body.toLowerCase().includes("hello")),
    "search results should contain the search term",
  );
  const noMatch = (await http.query(api.messages.search, {
    term: "does-not-exist",
  })) as Array<{ body: string }>;
  assert(noMatch.length === 0, "a nonexistent term should return no results");
  console.log(`  searching hello returned ${searched.length} messages`);

  step("vector search (ctx.vectorSearch)");
  const embedding = (axis: number): number[] =>
    Array.from({ length: 32 }, (_, index) => (index === axis ? 1 : 0));
  await http.mutation(api.documents.clear, {});
  await http.mutation(api.documents.add, {
    text: "e2e x axis",
    channel: "general",
    embedding: embedding(0),
  });
  await http.mutation(api.documents.add, {
    text: "e2e y axis",
    channel: "news",
    embedding: embedding(1),
  });
  const vectorResults = (await http.action(api.documents.search, {
    vector: embedding(0),
    limit: 1,
  })) as Array<{ _id: string; _score: number }>;
  assert(vectorResults.length === 1, "vector search should return 1 result");
  assert(vectorResults[0]!._score > 0.99, "the closest vector score should approach 1");
  const vectorFiltered = (await http.action(api.documents.search, {
    vector: embedding(0),
    limit: 10,
    channel: "news",
  })) as Array<{ _id: string; _score: number }>;
  assert(vectorFiltered.length === 1, "the channel filter should leave 1 result");
  assert(
    vectorFiltered[0]!._score < 0.01,
    "the y-axis vector is not similar to the x-axis query",
  );
  console.log(`  vector search returned ${vectorResults.length} results, filter applied`);

  step("final consistency check");
  const finalList = (await http.query(api.messages.list, {})) as Array<{ body: string }>;
  const bodies = new Set(finalList.map((message) => message.body));
  for (const expected of [
    "hello-http",
    "live-over-http",
    "live-over-ws",
    "from-action",
    "from-ws-action",
  ]) {
    assert(bodies.has(expected), `the final result should contain ${expected}`);
  }
  assert(
    finalList.length === 5,
    `there should be 5 messages at the end, actual ${finalList.length}`,
  );

  unsubscribe();
  unsubscribe2();
  wsClient.close();
  wsClient2.close();

  // ---------------------------------------------------------------------
  // Recovery of a system UDF subscription made before authentication.
  //
  // If a client subscribes to `_system/frontend/getSchemas` **before** admin
  // authentication, that query ends with QueryFailed because allowSystem=false.
  // Once authentication succeeds, SyncDO reruns existing subscriptions so this
  // connection recovers.
  //
  // Note: the official dashboard signs in first and subscribes afterwards, so this
  // ordering is not triggered in practice; this verifies protocol robustness, not
  // a regression case for the Schema page loading (that issue came from a
  // double-slash path, see http.ts / worker.ts / vite.config.ts).
  // ---------------------------------------------------------------------
  step("rerun a previously failed system UDF subscription after admin auth");
  const adminClient = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);

  let schemaValue: { active?: string } | undefined;
  let schemaUpdates = 0;
  const adminWaiters: Array<() => void> = [];
  const adminUnsub = adminClient.onUpdate(
    "_system/frontend/getSchemas:default" as never,
    { componentId: null } as never,
    (value: { active?: string }) => {
      schemaValue = value;
      schemaUpdates += 1;
      for (const wake of adminWaiters.splice(0)) wake();
    },
    () => {
      // The first (unauthenticated) subscription always fails, so it is ignored;
      // what matters is recovery after authentication.
    },
  );

  // Let the unauthenticated subscription fail once, then complete admin auth.
  await new Promise((resolve) => setTimeout(resolve, 200));
  (adminClient as unknown as { setAdminAuth: (token: string) => void }).setAdminAuth(
    adminKey,
  );

  await withTimeout(
    new Promise<void>((resolve) => {
      const check = () => {
        if (schemaValue?.active) resolve();
        else adminWaiters.push(check);
      };
      check();
    }),
    10_000,
    "system UDF subscription recovery after admin auth",
  );
  assert(schemaUpdates >= 1, "at least one system UDF result should arrive after auth");
  assert(
    typeof schemaValue?.active === "string" && schemaValue.active.length > 0,
    "getSchemas should return a non-empty active schema",
  );
  console.log(
    `  received the active schema after auth (${schemaValue!.active!.length} bytes)`,
  );
  adminUnsub();
  adminClient.close();

  console.log("\n✅ all end-to-end checks passed\n");
}

async function expectReject(
  action: () => Promise<unknown>,
  pattern: RegExp,
  message: string,
): Promise<void> {
  try {
    await withTimeout(action(), 10_000, message);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (pattern.test(text)) {
      console.log(`  correctly rejected: ${text}`);
      return;
    }
    throw new Error(`${message}, but the error message did not match: ${text}`);
  }
  throw new Error(`${message}, but the call succeeded`);
}

main().catch((error) => {
  console.error("\n❌ e2e failed:", error);
  process.exit(1);
});
