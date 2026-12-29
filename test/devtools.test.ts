import { describe, expect, jest, test } from "bun:test";
import { vultro } from "../src/vite/index.ts";
import {
  clampAnchor,
  clampPanelSize,
  decodeClientFrame,
  decodeServerFrame,
  DevToolsStore,
  observeWebSockets,
  parseLogLine,
  type ActivityEvent,
} from "../src/devtools/client.ts";
import { resolveDevToolsLocale } from "../src/devtools/i18n.ts";
import {
  createDevToolsHooks,
  resolveDevToolsOptions,
  vultroDevTools,
} from "../src/devtools/vite.ts";

/**
 * Call a plugin hook that Vite types as "function or { handler }".
 *
 * Vite 8 allows both shapes; the plugin itself always uses the function form, so the
 * test narrows once here instead of casting at every call site.
 */
function callHook(hook: unknown, ...args: unknown[]): unknown {
  if (typeof hook === "function") return hook(...args);
  if (hook && typeof hook === "object" && "handler" in hook) {
    const handler = (hook as { handler: (...values: unknown[]) => unknown })
      .handler;
    return handler(...args);
  }
  return undefined;
}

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
      {
        type: "mutation",
        requestId: 3,
        path: "messages:send",
        args: { body: "hi" },
      },
    ]);
    expect(
      decodeClientFrame(
        frame({
          type: "Action",
          requestId: 9,
          udfPath: "demo:run",
          args: [{}],
        }),
      ),
    ).toEqual([{ type: "action", requestId: 9, path: "demo:run", args: [{}] }]);
  });

  test("handshake and unknown frames", () => {
    expect(
      decodeClientFrame(frame({ type: "Authenticate", token: "t" })),
    ).toEqual([{ type: "connect", kind: "Authenticate" }]);
    expect(
      decodeClientFrame(frame({ type: "Connect", sessionId: "s" })),
    ).toEqual([{ type: "connect", kind: "Connect" }]);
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
          {
            type: "QueryUpdated",
            queryId: 1,
            value: { page: [] },
            logLines: ["log a"],
          },
          {
            type: "QueryFailed",
            queryId: 2,
            errorMessage: "nope",
            logLines: [],
          },
          { type: "QueryRemoved", queryId: 3 },
        ],
      }),
    );
    expect(ops).toEqual([
      {
        type: "query-updated",
        queryId: 1,
        value: { page: [] },
        logs: ["log a"],
      },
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
    expect(
      decodeServerFrame(frame({ type: "FatalError", error: "boom" })),
    ).toEqual([{ type: "fatal-error", message: "boom" }]);
  });
});

/** Store wired to a controllable clock so durations are deterministic. */
function storeWithClock(): {
  store: DevToolsStore;
  tick: (ms: number) => void;
} {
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
    // The protocol prefixes log lines with their level; the store splits it off.
    expect(store.logs()).toEqual([
      {
        at: expect.any(Number),
        path: "messages:send",
        kind: "mutation",
        level: "LOG",
        line: "sent hi",
      },
    ]);
  });

  test("a failed mutation keeps its error message", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "Mutation",
        requestId: 2,
        udfPath: "messages:send",
        args: {},
      }),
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

  test("subscriptions track update counts and every result becomes a row", () => {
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
    // A later push is a re-query (for example after a mutation): it must be
    // recorded too, marked as an update, timed from the previous result.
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
    const [update, initial] = store.activity() as [
      ActivityEvent,
      ActivityEvent,
    ];
    expect([update.trigger, update.updates, update.durationMs]).toEqual([
      "update",
      2,
      null,
    ]);
    expect([initial.trigger, initial.updates, initial.durationMs]).toEqual([
      "request",
      1,
      10,
    ]);

    // Removing the subscription drops it from the list.
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Remove", queryId: 9 }],
      }),
    );
    expect(store.subscriptions()).toHaveLength(0);
  });

  test("two connections with the same query id stay isolated", () => {
    const { store } = storeWithClock();
    const add = (path: string) =>
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: 1, udfPath: path, args: [{}] }],
      });
    const update = (value: unknown) =>
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 1, value }],
      });

    store.recordClientFrame(frame({ type: "Connect", sessionId: "a" }), 1);
    store.recordClientFrame(add("a:list"), 1);
    store.recordServerFrame(update(["a"]), 1);

    // 第二个连接重连不能清掉连接 1 的订阅，即使两者都使用 queryId 1。
    store.recordClientFrame(frame({ type: "Connect", sessionId: "b" }), 2);
    store.recordClientFrame(add("b:list"), 2);
    store.recordServerFrame(update(["b"]), 2);

    const rows = store.subscriptions();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.path === "a:list")?.lastValue).toEqual(["a"]);
    expect(rows.find((row) => row.path === "b:list")?.lastValue).toEqual(["b"]);

    store.recordServerFrame(update(["a2"]), 1);
    const after = store.subscriptions();
    expect(after.find((row) => row.path === "a:list")?.lastValue).toEqual([
      "a2",
    ]);
    expect(after.find((row) => row.path === "b:list")?.lastValue).toEqual([
      "b",
    ]);
  });

  test("a mutation and the live query it triggers are both recorded", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 1, udfPath: "todos:list", args: [{}] },
        ],
      }),
    );
    tick(5);
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 1, value: [1] }],
      }),
    );
    // The user adds a todo: the mutation runs, then the live query re-runs.
    store.recordClientFrame(
      frame({
        type: "Mutation",
        requestId: 2,
        udfPath: "todos:add",
        args: { text: "x" },
      }),
    );
    tick(3);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 2,
        success: true,
        result: "id",
      }),
    );
    tick(2);
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [{ type: "QueryUpdated", queryId: 1, value: [1, 2] }],
      }),
    );

    const rows = store.activity();
    expect(rows.map((row) => [row.kind, row.path, row.trigger])).toEqual([
      ["query", "todos:list", "update"],
      ["mutation", "todos:add", "request"],
      ["query", "todos:list", "request"],
    ]);
    // 推送间隔不是操作耗时；延迟统计只使用真实请求耗时。
    expect(rows[0]?.durationMs).toBeNull();
    expect(rows[0]?.updates).toBe(2);
  });

  test("a subscription push carrying logs becomes its own row", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 3, udfPath: "logs:list", args: [] },
        ],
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
        modifications: [
          { type: "Add", queryId: 4, udfPath: "broken:query", args: [] },
        ],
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
        frame({
          type: "Mutation",
          requestId,
          udfPath: `m${requestId}:run`,
          args: [],
        }),
      );
      tick(ms);
      store.recordServerFrame(
        frame({
          type: "MutationResponse",
          requestId,
          success: true,
          result: null,
        }),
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
        frame({
          type: "Mutation",
          requestId: index,
          udfPath: `m${index}:run`,
          args: [],
        }),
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
        modifications: [
          { type: "Add", queryId: 1, udfPath: "messages:list", args: [] },
        ],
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

test("limits panel resizing to available viewport space", () => {
  expect(clampPanelSize({ width: 1000, height: 100 }, 900, 600)).toEqual({
    width: 868,
    height: 280,
  });
  expect(clampPanelSize({ width: 1000, height: 600 }, 320, 200)).toEqual({
    width: 288,
    height: 168,
  });
});

describe("clampAnchor", () => {
  test("a free position inside the viewport is kept", () => {
    expect(clampAnchor({ x: 200, y: 120 }, 1440, 900, 920, 560)).toEqual({
      x: 200,
      y: 120,
    });
  });

  test("a position past an edge is pulled back with the margin", () => {
    // 1440 - 920 - 8 = 512, 900 - 560 - 8 = 332.
    expect(clampAnchor({ x: 5000, y: 5000 }, 1440, 900, 920, 560)).toEqual({
      x: 512,
      y: 332,
    });
    expect(clampAnchor({ x: -400, y: -400 }, 1440, 900, 920, 560)).toEqual({
      x: 8,
      y: 8,
    });
  });

  test("a viewport smaller than the overlay keeps it at the margin", () => {
    expect(clampAnchor({ x: 100, y: 100 }, 300, 300, 920, 560)).toEqual({
      x: 8,
      y: 8,
    });
  });
});

describe("overlay delivery through Vite's pipeline", () => {
  test("TanStack Start 开发入口先挂载浮层，生产构建不注入", () => {
    const hooks = createDevToolsHooks({ locale: "zh" });
    const entry = "\0virtual:tanstack-start-dev-client-entry";
    const source = 'import "./app.tsx";';
    hooks.configResolved({ command: "serve", mode: "development" });
    expect(hooks.transformStartClient(source, entry)).toBe(
      'import "virtual:vultro-devtools-bootstrap";\n' + source,
    );
    expect(
      hooks.loadStartBootstrap("\0virtual:vultro-devtools-bootstrap"),
    ).toContain('initDevTools({"position":"bottom-right","locale":"zh"})');
    expect(hooks.transformStartClient(source, "/app.tsx")).toBeUndefined();
    hooks.configResolved({ command: "build", mode: "production" });
    expect(hooks.transformStartClient(source, entry)).toBeUndefined();
  });
  test("主插件默认注入 DevTools，并尊重关闭选项和构建模式", () => {
    const development = { command: "serve", mode: "development", env: {} };
    const plugin = vultro();
    callHook(plugin.configResolved, development);
    expect(callHook(plugin.transformIndexHtml)).toHaveLength(1);

    const enabled = vultro({ prefix: "/convex", devtools: true });
    callHook(enabled.configResolved, development);
    expect(callHook(enabled.transformIndexHtml)).toHaveLength(1);

    const disabled = vultro({ prefix: "/convex", devtools: false });
    callHook(disabled.configResolved, development);
    expect(callHook(disabled.transformIndexHtml)).toEqual([]);

    callHook(plugin.configResolved, { ...development, command: "build" });
    expect(callHook(plugin.transformIndexHtml)).toEqual([]);
  });
  test("passes the configured default language through the module URL", () => {
    const hooks = createDevToolsHooks({ locale: "zh" });
    hooks.configResolved({ command: "serve", mode: "development" });
    const tag = hooks.transformIndexHtml()[0]!;
    expect(
      new URL(tag.attrs.src!, "http://localhost").searchParams.get("locale"),
    ).toBe("zh");
  });

  test("injects a module script that points at the compiled source file", () => {
    const plugin = vultroDevTools({ position: "top-left" });
    callHook(plugin.configResolved, {
      command: "serve",
      mode: "development",
      base: "/",
    });
    const tags = callHook(plugin.transformIndexHtml, "", {}) as Array<{
      tag: string;
      attrs: Record<string, string>;
      injectTo: string;
    }>;
    expect(tags).toHaveLength(1);
    const [tag] = tags;
    expect(tag?.tag).toBe("script");
    expect(tag?.injectTo).toBe("head-prepend");
    expect(tag?.attrs.type).toBe("module");
    // A real file URL: Vite compiles the TypeScript entry itself, so the plugin
    // ships no transpiler and no HTTP endpoint.
    // `v=` is the file mtime cache buster appended by the plugin.
    expect(tag?.attrs.src).toMatch(
      /^\/@fs\/.+client\.(ts|js)\?position=top-left(&v=\d+)?$/,
    );
  });

  test("allows Vite to serve the module's directory over /@fs", () => {
    const allow: string[] = [];
    const plugin = vultroDevTools();
    callHook(plugin.configResolved, {
      command: "serve",
      mode: "development",
      base: "/",
      server: { fs: { allow } },
    });
    expect(allow).toHaveLength(1);
    expect(allow[0]).toContain("devtools");
    // Vite 请求阶段按正斜杠比较；Windows 上不能把反斜杠路径直接塞进 allow。
    expect(allow[0]).not.toContain("\\");
    // Calling it twice must not duplicate the entry.
    callHook(plugin.configResolved, {
      command: "serve",
      mode: "development",
      base: "/",
      server: { fs: { allow } },
    });
    expect(allow).toHaveLength(1);
  });

  test("injects only in development", () => {
    const staging = vultroDevTools();
    callHook(staging.configResolved, {
      command: "serve",
      mode: "staging",
      base: "/",
    });
    expect(callHook(staging.transformIndexHtml, "", {})).toEqual([]);

    const build = vultroDevTools();
    callHook(build.configResolved, {
      command: "build",
      mode: "development",
      base: "/",
    });
    expect(callHook(build.transformIndexHtml, "", {})).toEqual([]);

    const disabled = vultroDevTools({ enabled: false });
    callHook(disabled.configResolved, {
      command: "serve",
      mode: "development",
      base: "/",
    });
    expect(callHook(disabled.transformIndexHtml, "", {})).toEqual([]);
  });

  test("prefixes the module URL with Vite's base", () => {
    const plugin = vultroDevTools();
    callHook(plugin.configResolved, {
      command: "serve",
      mode: "development",
      base: "/app/",
    });
    const tags = callHook(plugin.transformIndexHtml, "", {}) as Array<{
      attrs: Record<string, string>;
    }>;
    const src = tags[0]?.attrs.src ?? "";
    expect(src.startsWith("/app/@fs/")).toBe(true);
    expect(src).toContain("?position=bottom-right");
  });

  test("createDevToolsHooks stays inactive until configResolved says serve+development", () => {
    const hooks = createDevToolsHooks();
    expect(hooks.transformIndexHtml()).toEqual([]);
    hooks.configResolved({ command: "build", mode: "development" });
    expect(hooks.transformIndexHtml()).toEqual([]);
    hooks.configResolved({ command: "serve", mode: "development" });
    expect(hooks.transformIndexHtml()).toHaveLength(1);
  });
});

describe("DevTools language matching", () => {
  test("matches browser language tags in order and falls back to English", () => {
    expect(resolveDevToolsLocale("fr-FR", "zh-CN", "en-US")).toBe("zh");
    expect(resolveDevToolsLocale("en-GB", "zh-Hans")).toBe("en");
    expect(resolveDevToolsLocale("zho", "de-DE", null)).toBe("en");
  });
});

describe("performance aggregates", () => {
  /** Run one mutation / query and complete it after `ms`. */
  function run(
    store: DevToolsStore,
    tick: (ms: number) => void,
    kind: "query" | "mutation",
    path: string,
    ms: number,
    success = true,
  ) {
    if (kind === "mutation") {
      const id = Math.floor(Math.random() * 1_000_000);
      store.recordClientFrame(
        frame({ type: "Mutation", requestId: id, udfPath: path, args: [] }),
      );
      tick(ms);
      store.recordServerFrame(
        frame({
          type: "MutationResponse",
          requestId: id,
          success,
          ...(success ? { result: null } : { errorMessage: "boom" }),
        }),
      );
      return;
    }
    const id = Math.floor(Math.random() * 1_000_000);
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: id, udfPath: path, args: [] }],
      }),
    );
    tick(ms);
    store.recordServerFrame(
      frame({
        type: "Transition",
        modifications: [
          success
            ? { type: "QueryUpdated", queryId: id, value: [] }
            : { type: "QueryFailed", queryId: id, errorMessage: "boom" },
        ],
      }),
    );
  }

  test("average / p90 / errors per kind", () => {
    const { store, tick } = storeWithClock();
    run(store, tick, "mutation", "a:one", 10);
    run(store, tick, "mutation", "b:two", 20);
    run(store, tick, "mutation", "c:three", 30);
    run(store, tick, "mutation", "d:fail", 5, false);
    // Failed calls still took time, so they are part of the latency figures.
    expect(store.average("mutation")).toBe(16.25);
    expect(store.percentile("mutation", 90)).toBe(30);
    expect(store.errorsOf("mutation")).toBe(1);
    expect(store.average("query")).toBeNull();
  });

  test("byFunction groups by path with calls, average and errors", () => {
    const { store, tick } = storeWithClock();
    run(store, tick, "query", "todos:list", 10);
    run(store, tick, "query", "todos:list", 30);
    run(store, tick, "query", "todos:list", 50, false);
    run(store, tick, "mutation", "todos:add", 40);
    const rows = store.byFunction();
    const list = rows.find((row) => row.path === "todos:list");
    expect(list).toMatchObject({ kind: "query", calls: 3, errors: 1 });
    // The failed call also produced a duration (50ms), so it counts in the latency.
    expect(list?.average).toBe(30);
    expect(list?.p95).toBe(50);
    expect(rows.find((row) => row.path === "todos:add")?.calls).toBe(1);
  });
});

describe("log levels", () => {
  test("the protocol prefix is split into level and message", () => {
    expect(parseLogLine("[WARN] disk almost full")).toEqual({
      level: "WARN",
      message: "disk almost full",
    });
    expect(parseLogLine("[ERROR] boom")).toEqual({
      level: "ERROR",
      message: "boom",
    });
    // A line without a prefix is still captured, at the default level.
    expect(parseLogLine("plain line")).toEqual({
      level: "LOG",
      message: "plain line",
    });
  });

  test("logs keep their level in the store", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 1, udfPath: "demo:log", args: [] }),
    );
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 1,
        success: true,
        result: null,
        logLines: ["[LOG] one", "[WARN] two", "[ERROR] three"],
      }),
    );
    expect(store.logs().map((entry) => [entry.level, entry.line])).toEqual([
      ["ERROR", "three"],
      ["WARN", "two"],
      ["LOG", "one"],
    ]);
  });
});

describe("subscription bookkeeping", () => {
  test("each query id is its own subscription, like the official overlay", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 1, udfPath: "todos:list", args: [{}] },
        ],
      }),
    );
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 2, udfPath: "todos:list", args: [{}] },
        ],
      }),
    );
    // No dedupe by path+args: the client really holds two ids and the tab says so.
    expect(store.subscriptions().map((item) => item.queryId)).toEqual([1, 2]);
    // Each subscription also keeps its own "subscribed" row until its first result.
    expect(
      store.activity().filter((event) => event.status === "pending"),
    ).toHaveLength(2);
  });

  test("the same function with different args stays two subscriptions", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          {
            type: "Add",
            queryId: 1,
            udfPath: "todos:list",
            args: [{ filter: "all" }],
          },
        ],
      }),
    );
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          {
            type: "Add",
            queryId: 2,
            udfPath: "todos:list",
            args: [{ filter: "done" }],
          },
        ],
      }),
    );
    expect(store.subscriptions()).toHaveLength(2);
  });

  test("a new connection clears the previous subscription set", () => {
    const { store } = storeWithClock();
    store.recordClientFrame(
      frame({
        type: "ModifyQuerySet",
        modifications: [
          { type: "Add", queryId: 1, udfPath: "todos:list", args: [{}] },
        ],
      }),
    );
    expect(store.subscriptions()).toHaveLength(1);
    // Reconnect: the client re-adds everything on the new socket.
    store.recordClientFrame(frame({ type: "Connect", sessionId: "next" }));
    expect(store.subscriptions()).toHaveLength(0);
  });
});

describe("latency samples", () => {
  test("buckets completed operations per second, oldest first", () => {
    const { store, tick } = storeWithClock();
    // now starts at 1000; one mutation now, another 2.5s later.
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 1, udfPath: "a:one", args: [] }),
    );
    tick(40);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 1,
        success: true,
        result: null,
      }),
    );
    tick(2500);
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 2, udfPath: "a:two", args: [] }),
    );
    tick(80);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 2,
        success: true,
        result: null,
      }),
    );

    const samples = store.latencySamples("mutation", 60);
    expect(samples).toHaveLength(60);
    // The newest second (last slot) holds the 80ms mutation.
    expect(samples[59]).toBe(80);
    // Two seconds earlier: the 40ms one.
    expect(samples[57]).toBe(40);
    expect(samples.filter((value) => value !== null)).toHaveLength(2);
    // No queries recorded, so the query series is empty.
    expect(
      store.latencySamples("query", 60).every((value) => value === null),
    ).toBe(true);
  });

  test("operations older than the window are ignored", () => {
    const { store, tick } = storeWithClock();
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 1, udfPath: "a:one", args: [] }),
    );
    tick(20);
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 1,
        success: true,
        result: null,
      }),
    );
    tick(120_000);
    expect(
      store.latencySamples("all", 60).every((value) => value === null),
    ).toBe(true);
  });
});

describe("time travel snapshots", () => {
  /** Minimal localStorage stub: Bun has no localStorage global. */
  function withStorage(run: () => void): void {
    const data = new Map<string, string>();
    const stub = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    };
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { localStorage: stub };
    try {
      run();
    } finally {
      (globalThis as { window?: unknown }).window = previous;
    }
  }

  test("save, list, restore and delete", () => {
    withStorage(() => {
      const { store, tick } = storeWithClock();
      store.recordClientFrame(
        frame({
          type: "Mutation",
          requestId: 1,
          udfPath: "todos:add",
          args: [],
        }),
      );
      tick(30);
      store.recordServerFrame(
        frame({
          type: "MutationResponse",
          requestId: 1,
          success: true,
          result: null,
        }),
      );

      const snapshot = store.saveSnapshot();
      expect(snapshot).not.toBeNull();
      expect(store.snapshots()).toHaveLength(1);
      expect(store.snapshots()[0]?.label).toBe("1 events");

      // Wipe the history, then restore it from the snapshot.
      store.clear();
      expect(store.activity()).toHaveLength(0);
      expect(store.restoreSnapshot(snapshot?.id ?? 0)).toBe(true);
      expect(store.activity()).toHaveLength(1);
      expect(store.activity()[0]?.path).toBe("todos:add");

      store.deleteSnapshot(snapshot?.id ?? 0);
      expect(store.snapshots()).toHaveLength(0);
    });
  });

  test("saving an empty history does nothing", () => {
    withStorage(() => {
      const { store } = storeWithClock();
      expect(store.saveSnapshot()).toBeNull();
      expect(store.snapshots()).toHaveLength(0);
    });
  });

  test("only the newest ten snapshots are kept", () => {
    withStorage(() => {
      const { store } = storeWithClock();
      store.recordClientFrame(
        frame({
          type: "Mutation",
          requestId: 1,
          udfPath: "todos:add",
          args: [],
        }),
      );
      for (let index = 0; index < 12; index += 1) store.saveSnapshot();
      expect(store.snapshots()).toHaveLength(10);
    });
  });

  test("removes old activity storage and keeps new activity in memory", () => {
    withStorage(() => {
      const key = "vultro-devtools:events";
      window.localStorage.setItem(key, '{"version":1,"events":[{"id":1}]}');
      const { store } = storeWithClock();
      store.loadSettings();
      expect(window.localStorage.getItem(key)).toBeNull();
      expect(store.activity()).toEqual([]);
      store.recordClientFrame(
        frame({
          type: "Mutation",
          requestId: 1,
          udfPath: "todos:add",
          args: [],
        }),
      );
      expect(store.activity()).toHaveLength(1);
      expect(window.localStorage.getItem(key)).toBeNull();
    });
  });
});

describe("disconnect cleanup", () => {
  test("drops one connection's subscriptions and pending requests only", () => {
    const { store } = storeWithClock();
    const add = (path: string) =>
      frame({
        type: "ModifyQuerySet",
        modifications: [{ type: "Add", queryId: 1, udfPath: path, args: [] }],
      });
    store.recordClientFrame(frame({ type: "Connect", sessionId: "a" }), 1);
    store.recordClientFrame(add("a:list"), 1);
    store.recordClientFrame(frame({ type: "Connect", sessionId: "b" }), 2);
    store.recordClientFrame(add("b:list"), 2);
    store.recordClientFrame(
      frame({ type: "Mutation", requestId: 8, udfPath: "a:save", args: [] }),
      1,
    );

    store.disconnect(1);
    expect(store.subscriptions().map((sub) => sub.path)).toEqual(["b:list"]);
    // 已清掉 pendingRequests，关闭连接后迟到的响应不能再改写旧请求记录。
    store.recordServerFrame(
      frame({
        type: "MutationResponse",
        requestId: 8,
        success: true,
        result: null,
      }),
      1,
    );
    expect(
      store.activity().find((event) => event.path === "a:save")?.status,
    ).toBe("pending");
  });
});

/** 测试用原生 WebSocket 替身：派发真实 DOM 事件，记录 send 调用。 */
class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly sent: unknown[] = [];

  send(data: unknown): void {
    this.sent.push(data);
  }
}

/**
 * 模拟浏览器原生 WebSocket 的属性访问器（如 onmessage）：
 * getter 返回应用赋值给属性的原始处理函数，内部再注册事件监听。
 */
type FakeHandlerEntry = { handler: unknown; listener?: EventListener };
const fakeHandlers = new WeakMap<
  FakeWebSocket,
  Map<string, FakeHandlerEntry>
>();
for (const type of ["open", "message", "error", "close"]) {
  Object.defineProperty(FakeWebSocket.prototype, `on${type}`, {
    configurable: true,
    get(this: FakeWebSocket) {
      return fakeHandlers.get(this)?.get(type)?.handler ?? null;
    },
    set(this: FakeWebSocket, value: unknown) {
      const handlers =
        fakeHandlers.get(this) ?? new Map<string, FakeHandlerEntry>();
      fakeHandlers.set(this, handlers);
      const previous = handlers.get(type);
      if (previous?.listener) this.removeEventListener(type, previous.listener);
      if (typeof value === "function") {
        const handler = value as (this: FakeWebSocket, event: Event) => unknown;
        const listener: EventListener = (event) => {
          handler.call(this, event);
        };
        handlers.set(type, { handler: value, listener });
        this.addEventListener(type, listener);
      } else {
        handlers.set(type, { handler: null });
      }
    },
  });
}

/** 在测试期间提供最小 window：只含 WebSocket 与计时器，并确保恢复全局。 */
function withFakeWindow(run: () => void): void {
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    WebSocket: FakeWebSocket,
    setTimeout: (handler: () => void, timeout?: number, ...args: unknown[]) =>
      globalThis.setTimeout(handler, timeout, ...args),
    clearTimeout: (id: number) => globalThis.clearTimeout(id),
  };
  try {
    run();
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
}

function openFakeSocket(): FakeWebSocket & WebSocket {
  const scope = globalThis as unknown as {
    window: { WebSocket: new (url: string) => FakeWebSocket };
  };
  return new scope.window.WebSocket("ws://localhost") as FakeWebSocket &
    WebSocket;
}

describe("WebSocket observation", () => {
  test("jittered inbound messages keep order and share one delay per event", () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    withFakeWindow(() => {
      const delays = [30, 0];
      let calls = 0;
      const cleanup = observeWebSockets(
        () => {},
        () => {
          calls += 1;
          return delays.shift() ?? 0;
        },
      );
      try {
        const socket = openFakeSocket();
        const received: string[] = [];
        socket.addEventListener("message", (event) => {
          received.push(`a:${(event as MessageEvent).data}`);
        });
        socket.addEventListener("message", (event) => {
          received.push(`b:${(event as MessageEvent).data}`);
        });
        socket.onmessage = (event) => {
          received.push(`prop:${(event as MessageEvent).data}`);
        };
        socket.onclose = () => {
          received.push("close");
        };

        socket.dispatchEvent(new MessageEvent("message", { data: "m1" }));
        socket.dispatchEvent(new MessageEvent("message", { data: "m2" }));
        socket.dispatchEvent(new Event("close"));
        // 三条消息 / 事件只调用两次 getDelay，且 close 不能越过尚未投递的消息。
        expect(calls).toBe(2);
        jest.advanceTimersByTime(29);
        expect(received).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(received).toEqual([
          "a:m1",
          "b:m1",
          "prop:m1",
          "a:m2",
          "b:m2",
          "prop:m2",
          "close",
        ]);
      } finally {
        cleanup();
        jest.useRealTimers();
      }
    });
  });

  test("cleanup restores listeners, handlers and flushes queued frames", () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000_000);
    withFakeWindow(() => {
      const cleanup = observeWebSockets(
        () => {},
        () => 50,
      );
      try {
        const socket = openFakeSocket();
        const received: string[] = [];
        const listener = (event: Event) => {
          received.push(`listener:${(event as MessageEvent).data}`);
        };
        const onMessage = function (this: WebSocket, event: Event) {
          received.push(`prop:${(event as MessageEvent).data}`);
        };
        let closed = false;
        socket.addEventListener("message", listener);
        socket.onmessage = onMessage as (event: MessageEvent) => unknown;
        socket.onclose = () => {
          closed = true;
        };
        socket.send("queued-out");
        socket.dispatchEvent(
          new MessageEvent("message", { data: "queued-in" }),
        );
        expect(socket.sent).toEqual([]);
        expect(received).toEqual([]);

        cleanup();
        expect(socket.sent).toEqual(["queued-out"]);
        expect(received).toEqual(["listener:queued-in", "prop:queued-in"]);
        expect(socket.onmessage).toBe(onMessage);

        // 清理后继续收到消息、发送帧，并且移除监听仍按原生语义生效。
        socket.dispatchEvent(new MessageEvent("message", { data: "next" }));
        expect(received).toContain("listener:next");
        expect(received).toContain("prop:next");
        socket.send("after");
        expect(socket.sent).toEqual(["queued-out", "after"]);
        socket.dispatchEvent(new Event("close"));
        expect(closed).toBe(true);
        socket.removeEventListener("message", listener);
        received.length = 0;
        socket.dispatchEvent(new MessageEvent("message", { data: "last" }));
        expect(received).toEqual(["prop:last"]);
      } finally {
        cleanup();
        jest.useRealTimers();
      }
    });
  });

  test("native close reports its connection id to the cleanup callback", () => {
    withFakeWindow(() => {
      const closed: number[] = [];
      const cleanup = observeWebSockets(
        () => {},
        () => 0,
        (connectionId) => closed.push(connectionId),
      );
      try {
        const first = openFakeSocket();
        openFakeSocket();
        first.dispatchEvent(new Event("close"));
        expect(closed).toEqual([1]);
      } finally {
        cleanup();
      }
    });
  });
});
