import { describe, expect, test } from "bun:test";
import {
  decodeClientFrame,
  decodeServerFrame,
  DevToolsStore,
  type ActivityEvent,
} from "../src/devtools/client.ts";
import { DEVTOOLS_MODULE_PATH, vultroDevTools } from "../src/devtools/plugin.ts";

/** JSON frame helper: the protocol is plain JSON over the socket. */
function frame(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

describe("decodeClientFrame", () => {
  test("ModifyQuerySet decodes adds and removes", () => {
    const ops = decodeClientFrame(
      frame({
        type: "ModifyQuerySet",
        baseVersion: 1,
        newVersion: 2,
        modifications: [
          { type: "Add", queryId: 7, udfPath: "messages:list", args: [{}] },
          { type: "Remove", queryId: 4 },
        ],
      }),
    );
    expect(ops).toEqual([
      { type: "query-add", queryId: 7, path: "messages:list", args: [{}] },
      { type: "query-remove", queryId: 4 },
    ]);
  });

  test("Mutation and Action carry the request id, path and args", () => {
    expect(
      decodeClientFrame(
        frame({
          type: "Mutation",
          requestId: 3,
          udfPath: "messages:send",
          args: { body: "hi" },
        }),
      ),
    ).toEqual([
      { type: "mutation", requestId: 3, path: "messages:send", args: { body: "hi" } },
    ]);
    expect(
      decodeClientFrame(
        frame({ type: "Action", requestId: 9, udfPath: "demo:run", args: [{}] }),
      ),
    ).toEqual([{ type: "action", requestId: 9, path: "demo:run", args: [{}] }]);
  });

  test("Authenticate and unknown frames are surfaced without semantics", () => {
    expect(decodeClientFrame(frame({ type: "Authenticate", token: "t" }))).toEqual([
      { type: "authenticate" },
    ]);
    expect(decodeClientFrame(frame({ type: "Ping" }))).toEqual([
      { type: "other", kind: "Ping" },
    ]);
  });

  test("non-JSON and malformed frames are ignored", () => {
    expect(decodeClientFrame("not json")).toEqual([]);
    expect(decodeClientFrame("[]")).toEqual([]);
    expect(
      decodeClientFrame(
        frame({ type: "ModifyQuerySet", modifications: [{ type: "Add" }] }),
      ),
    ).toEqual([]);
  });
});

describe("decodeServerFrame", () => {
  test("Transition decodes updated, failed and removed queries", () => {
    const ops = decodeServerFrame(
      frame({
        type: "Transition",
        startVersion: 1,
        endVersion: 2,
        modifications: [
          { type: "QueryUpdated", queryId: 1, value: { page: [] }, logLines: ["log a"] },
          { type: "QueryFailed", queryId: 2, errorMessage: "nope", logLines: [] },
          { type: "QueryRemoved", queryId: 3 },
        ],
      }),
    );
    expect(ops).toEqual([
      { type: "query-updated", queryId: 1, value: { page: [] }, logs: ["log a"] },
      { type: "query-failed", queryId: 2, error: "nope", logs: [] },
      { type: "query-removed", queryId: 3 },
    ]);
  });

  test("MutationResponse success and failure", () => {
    expect(
      decodeServerFrame(
        frame({
          type: "MutationResponse",
          requestId: 5,
          success: true,
          result: { success: true },
          logLines: ["sent"],
        }),
      ),
    ).toEqual([
      {
        type: "mutation-response",
        requestId: 5,
        success: true,
        result: { success: true },
        logs: ["sent"],
      },
    ]);
    expect(
      decodeServerFrame(
        frame({
          type: "MutationResponse",
          requestId: 6,
          success: false,
          errorMessage: "bad",
        }),
      ),
    ).toEqual([
      {
        type: "mutation-response",
        requestId: 6,
        success: false,
        error: "bad",
        logs: [],
      },
    ]);
  });

  test("FatalError is reported as an error frame", () => {
    expect(decodeServerFrame(frame({ type: "FatalError", error: "boom" }))).toEqual([
      { type: "fatal-error", message: "boom" },
    ]);
  });
});

/** Store wired to a controllable clock so durations are deterministic. */
function storeWithClock(): { store: DevToolsStore; tick: (ms: number) => void } {
  const store = new DevToolsStore();
  let now = 1000;
  store.setClock(() => now);
  return {
    store,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe("DevToolsStore", () => {
  test("records a mutation from request to response with its duration", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "Mutation",
        requestId: 1,
        udfPath: "messages:send",
        args: { body: "hi" },
      }),
    );
    expect(store.activity()[0]).toMatchObject({
      kind: "mutation",
      path: "messages:send",
      status: "pending",
      durationMs: null,
    });

    tick(42);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 1,
        success: true,
        result: { success: true },
        logLines: ["sent hi"],
      }),
    );
    const [event] = store.activity() as [ActivityEvent];
    expect(event.status).toBe("success");
    expect(event.durationMs).toBe(42);
    expect(event.result).toEqual({ success: true });
    expect(event.logs).toEqual(["sent hi"]);
    expect(store.logs()).toEqual([
      {
        at: expect.any(Number),
        path: "messages:send",
        kind: "mutation",
        line: "sent hi",
      },
    ]);
  });

  test("a failed mutation keeps its error message", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 2, udfPath: "messages:send", args: {} }),
    );
    tick(5);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 2,
        success: false,
        errorMessage: "bad args",
      }),
    );
    const [event] = store.activity() as [ActivityEvent];
    expect(event.status).toBe("error");
    expect(event.error).toBe("bad args");
  });

  test("subscriptions track update counts and only log first results", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 9, udfPath: "messages:list", args: [{}] },
        ],
      }),
    );
    tick(10);
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 9, value: [1] }],
      }),
    );
    tick(10);
    // A later push without log lines must not add a second activity row.
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 9, value: [1, 2] }],
      }),
    );

    expect(store.subscriptions()).toHaveLength(1);
    expect(store.subscriptions()[0]).toMatchObject({
      queryId: 9,
      path: "messages:list",
      updates: 2,
      lastValue: [1, 2],
    });
    expect(store.activity()).toHaveLength(1);

    // Removing the subscription drops it from the list.
    store.recordClientFrame(
      frame({ type: "ModifyQuerySet", modifications: [{ type: "Remove", queryId: 9 }] }),
    );
    expect(store.subscriptions()).toHaveLength(0);
  });

  test("a subscription push carrying logs becomes its own row", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: 3, udfPath: "logs:list", args: [] }],
      }),
    );
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 3, value: [] }],
      }),
    );
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [
          { type: "QueryUpdated", queryId: 3, value: [], logLines: ["tick"] },
        ],
      }),
    );
    expect(store.activity()).toHaveLength(2);
    expect(store.logs()[0]?.line).toBe("tick");
  });

  test("a failing query is reported as an error row", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: 4, udfPath: "broken:query", args: [] }],
      }),
    );
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [
          { type: "QueryFailed", queryId: 4, errorMessage: "validator failed" },
        ],
      }),
    );
    expect(store.activity()[0]).toMatchObject({
      status: "error",
      error: "validator failed",
    });
    expect(store.subscriptions()[0]?.error).toBe("validator failed");
  });

  test("percentiles and slowest use completed durations only", () => {
    const { store, tick } = storeWithClock();
    const run = (requestId: number, ms: number) => {
      store.recordClientFrame(
        frame({ type: "Mutation", requestId, udfPath: `m${requestId}:run`, args: [] }),
      );
      tick(ms);
      store.recordServerFrame(
        frame({ type: "MutationResponse", requestId, success: true, result: null }),
      );
    };
    run(1, 10);
    run(2, 20);
    run(3, 30);
    run(4, 40);
    // Pending operations have no duration and must not skew the numbers.
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 5, udfPath: "m5:run", args: [] }),
    );

    expect(store.percentile("mutation", 50)).toBe(20);
    expect(store.percentile("mutation", 95)).toBe(40);
    expect(store.percentile("query", 50)).toBeNull();
    expect(store.slowest(2).map((event) => event.durationMs)).toEqual([40, 30]);
    expect(store.counts().mutation).toBe(5);
  });

  test("history is capped at the configured limit", () => {
    const store = new DevToolsStore(3);
    store.setClock(() => 0);
    for (let index = 0; index < 6; index += 1) {
      store.recordClientFrame(
        frame({ type: "Mutation", requestId: index, udfPath: `m${index}:run`, args: [] }),
      );
    }
    expect(store.activity().map((event) => event.path)).toEqual([
      "m5:run",
      "m4:run",
      "m3:run",
    ]);
  });

  test("clear drops history but keeps live subscriptions", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: 1, udfPath: "messages:list", args: [] }],
      }),
    );
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 1, value: [] }],
      }),
    );
    store.clear();
    expect(store.activity()).toEqual([]);
    expect(store.logs()).toEqual([]);
    expect(store.subscriptions()).toHaveLength(1);
  });
});

describe("vultroDevTools plugin", () => {
  /** Minimal stand-in for the Vite dev server the plugin touches. */
  function fakeServer() {
    const routes = new Map<string, (request: unknown, response: unknown) => void>();
    return {
      server: {
        middlewares: {
          use(route: string, handler: (request: unknown, response: unknown) => void) {
            routes.set(route, handler);
          },
        },
      },
      routes,
    };
  }

  /** Minimal response that captures what the middleware writes. */
  function fakeResponse() {
    const captured = {
      headers: {} as Record<string, string>,
      statusCode: 200,
      body: "",
      setHeader(name: string, value: string) {
        captured.headers[name] = value;
      },
      end(body: string) {
        captured.body = body;
      },
    };
    return captured;
  }

  /**
   * Call a plugin hook that Vite types as "function or { handler }".
   *
   * Vite 8 allows both shapes; the plugin itself always uses the function form, so
   * the test narrows once here instead of casting at every call.
   */
  function callHook(hook: unknown, ...args: unknown[]): unknown {
    if (typeof hook === "function") return hook(...args);
    if (hook && typeof hook === "object" && "handler" in hook) {
      const handler = (hook as { handler: (...values: unknown[]) => unknown }).handler;
      return handler(...args);
    }
    return undefined;
  }

  test("injects the overlay only in development mode", () => {
    const plugin = vultroDevTools({ position: "top-left" });
    callHook(plugin.configResolved, { command: "serve", mode: "development" });
    const tags = callHook(plugin.transformIndexHtml, "", {});
    expect(tags).toEqual([
      {
        tag: "script",
        attrs: {
          type: "module",
          src: `${DEVTOOLS_MODULE_PATH}?position=top-left`,
        },
        injectTo: "head-prepend",
      },
    ]);

    const staging = vultroDevTools();
    callHook(staging.configResolved, { command: "serve", mode: "staging" });
    expect(callHook(staging.transformIndexHtml, "", {})).toEqual([]);

    const disabled = vultroDevTools({ enabled: false });
    callHook(disabled.configResolved, { command: "serve", mode: "development" });
    expect(callHook(disabled.transformIndexHtml, "", {})).toEqual([]);
  });

  test("serves the overlay as JavaScript", async () => {
    const plugin = vultroDevTools();
    callHook(plugin.configResolved, { command: "serve", mode: "development" });
    const { server, routes } = fakeServer();
    callHook(plugin.configureServer, server);
    const handler = routes.get(DEVTOOLS_MODULE_PATH);
    expect(typeof handler).toBe("function");

    const response = fakeResponse();
    await (handler as (request: unknown, response: unknown) => Promise<void>)(
      {},
      response,
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers["Content-Type"]).toContain("javascript");
    expect(response.headers["Cache-Control"]).toBe("no-store");
    // Transpiled output: the overlay title survives, TypeScript syntax does not.
    expect(response.body).toContain("Vultro DevTools");
    expect(response.body).not.toContain("interface ActivityEvent");
  });

  test("stays out of production serves", () => {
    const plugin = vultroDevTools();
    callHook(plugin.configResolved, { command: "serve", mode: "production" });
    const { server, routes } = fakeServer();
    callHook(plugin.configureServer, server);
    expect(routes.size).toBe(0);
  });
});
