/**
 * ============================================================================
 * Bun handler
 * ============================================================================
 *
 * Produces a handler object that can be passed straight to `Bun.serve()`:
 *
 * ```ts
 * const handler = createBunHandler(runtime);
 * Bun.serve({ port: 3000, routes: { "/*": index }, ...handler });
 * ```
 *
 * Why a handler is returned instead of calling `Bun.serve` itself:
 *
 * - **route composition belongs to the application**. The app decides how the frontend
 *   page is mounted (HTML import, static directory, or no page at all) and whether extra
 *   routes are needed; the library should not lock that down;
 * - the handler is a plain object (`{ fetch, websocket }`) that can be spread into any
 *   `Bun.serve` configuration and can also be invoked directly by tests;
 * - the frontend page is mounted by the app via `routes: { "/*": htmlBundle }` —
 *   `Bun.HTMLBundle` can only be used as a route value, and putting it into
 *   `new Response()` only yields `"[object HTMLBundle]"`, so this step must happen in
 *   the caller's `Bun.serve`.
 *
 * On route precedence (measured): more specific patterns in `routes` win over wildcards,
 * so if an app registers both `/api/*` and `/*`, the API is never swallowed by the SPA
 * fallback.
 *
 * On the WebSocket lifecycle: Bun's `server.upgrade()` only performs the handshake; the
 * real `ServerWebSocket` only arrives in `websocket.open(ws)`. `attach` must therefore
 * happen inside `open` — during `fetch` there is only `request`, no sendable connection
 * object.
 */

import type { BunRuntime } from "./runtime.ts";
import { attachBunSocket, isLocalHost, syncSocketDataToString } from "./runtime.ts";

/**
 * Session data attached to a WebSocket connection.
 *
 * `Bun.serve`'s `server.upgrade(request, { data })` carries it into `ws.data` of
 * `websocket.open(ws)`.
 */
export interface BunSocketData {
  /**
   * Whether this connection comes from the local machine (and is trusted).
   *
   * Decided from the real remote address of `server.requestIP()`, **not** the hostname —
   * the hostname comes from the Host header and can be forged by clients.
   */
  local: boolean;
  /** Connection state created by `SyncEngine` after `open`. */
  connection?: ReturnType<typeof attachBunSocket>;
}

/**
 * The part of the server handle `Bun.serve` passes to fetch / route handlers that is used
 * here.
 *
 * Only `upgrade` is declared: the WebSocket handshake needs it and nothing else in this
 * wrapper depends on the remaining capabilities. A minimal interface avoids binding to a
 * specific Bun version's types.
 */
interface BunServerHandle {
  upgrade(request: Request, options?: { data: BunSocketData }): boolean;
  /** Real remote address; used to decide whether the connection is local. */
  requestIP?(request: Request): { address: string } | null;
}

/**
 * Handler that can be spread into `Bun.serve({ ...handler })` directly.
 *
 * `Bun.ServerWebSocket` is used instead of a custom shape: `Bun.serve` strictly
 * type-matches the `websocket` field, and a custom "minimal shape" cannot be assigned
 * because it lacks the methods beyond `data`.
 */
export interface BunHandler {
  fetch(request: Request, server: BunServerHandle): Promise<Response | undefined>;
  websocket: {
    open(ws: Bun.ServerWebSocket<BunSocketData>): void;
    message(ws: Bun.ServerWebSocket<BunSocketData>, message: string | Buffer): void;
    close(ws: Bun.ServerWebSocket<BunSocketData>): void;
  };
}

/** Options for `createBunHandler`. */
export interface BunHandlerOptions {
  /**
   * Overrides the runtime's route prefix.
   *
   * **Usually not needed**: `createBunRuntime({ prefix })` already handles stripping the
   * prefix in the handler and appending it to `deploymentUrl`. This is only for tests or
   * special cases.
   */
  prefix?: string;
  /**
   * Transport; defaults to `"tcp"`.
   *
   * With `Bun.serve({ unix })` the `server.requestIP()` returns `null`, so the socket
   * address cannot be used to determine the origin. A Unix socket is only reachable by
   * local processes (for example the Vite dev proxy), so passing `"unix"` treats
   * "no peer address" as a local connection.
   */
  transport?: "tcp" | "unix";
}

/**
 * Creates a Bun handler.
 *
 * Handles three kinds of requests:
 * 1. `WS /api/<version>/sync`: upgrade to WebSocket and hand it to `SyncEngine`;
 * 2. `/api/*`, `/_storage/*`, `/health` and similar: hand them to the Convex HTTP API;
 * 3. everything else: return 404 (pages are handled by the caller's `routes`).
 */
export function createBunHandler(
  runtime: BunRuntime,
  options: BunHandlerOptions = {},
): BunHandler {
  // Whether local token-less access is enabled is decided by the runtime (see
  // `BunRuntimeOptions.trustLocalhost`), so applications configure it in one place only.
  const { trustLocalhost } = runtime;
  // Default to the prefix already normalized by the runtime; only an explicit
  // options.prefix overrides it.
  const routePrefix = options.prefix ? normalizePrefix(options.prefix) : runtime.prefix;
  const fetchHandler = async (
    request: Request,
    server: BunServerHandle,
  ): Promise<Response | undefined> => {
    // "Is this local" must be computed **before any Request is rebuilt**.
    //
    // Bun's `server.requestIP()` only recognizes the Request object it created itself;
    // once cloned with `new Request(url, request)`, passing it to requestIP returns
    // `null` (measured). The double-slash normalization below rebuilds the Request, so
    // deciding after it would misclassify local requests as external and make the
    // dashboard return 403.
    const local = trustLocalhost && isLocalPeer(server, request, options.transport);

    // Keep the original request: the WebSocket upgrade must use it, never a rebuilt one.
    //
    // `server.upgrade()` only recognizes the Request object Bun created itself; an object
    // rebuilt with `new Request(url, request)` makes the handshake fail outright
    // (measured: the original succeeds, the rebuilt one ends in ERROR).
    const originalRequest = request;

    // Strip the route prefix: only the path entering the handler changes, the kernel
    // receives the original path.
    //
    // This must happen after `requestIP()` — it rebuilds the Request, and
    // `requestIP()` only recognizes the object Bun created itself (see the comment above).
    if (routePrefix) {
      const stripped = stripPrefix(request, routePrefix);
      if (!stripped) {
        // Not under the prefix: the handler only owns paths inside the prefix and leaves
        // the rest to the caller's `routes` or a 404. Returning `undefined` here is not an
        // option — Bun reports "Expected a Response object" (measured).
        return new Response("Not found", { status: 404 });
      }
      request = stripped;
    }

    // Collapse duplicated leading slashes.
    //
    // The official dashboard concatenates request URLs (`deploymentUrl + "/api/shapes2"`),
    // so a deployment URL with a trailing slash yields `//api/...`. Without normalization
    // the `startsWith("/api/")` checks below would miss.
    {
      const probe = new URL(request.url);
      if (probe.pathname.startsWith("//")) {
        probe.pathname = probe.pathname.replace(/^\/{2,}/, "/");
        request = new Request(probe, request);
      }
    }
    const url = new URL(request.url);

    // WebSocket sync: Convex clients always connect to /api/<version>/sync.
    if (url.pathname === "/sync" || url.pathname.endsWith("/sync")) {
      // Upgrade with the original request (a rebuilt Request fails the handshake); the
      // path check already used the prefix-stripped `url.pathname`.
      const upgraded = server.upgrade(originalRequest, { data: { local } });
      return upgraded
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (isApiPath(url.pathname)) {
      // `local` is decided from the real remote address (`server.requestIP`), not the
      // Host header. It decides whether trusted endpoints such as `_system/frontend/*`
      // may be called.
      return runtime.handle(request, { local });
    }

    return new Response("Not found", { status: 404 });
  };

  return {
    fetch: fetchHandler,
    websocket: {
      open(ws) {
        // Only now is the sendable ServerWebSocket available; hand it to the sync engine.
        ws.data.connection = attachBunSocket(
          runtime.sync,
          {
            send: (data: string) => ws.send(data),
            close: (code?: number, reason?: string) => ws.close(code, reason),
          },
          { local: ws.data.local },
        );
      },
      message(ws, message) {
        const connection = ws.data.connection;
        if (!connection) return;
        void runtime.sync.receive(connection, syncSocketDataToString(message));
      },
      close(ws) {
        const connection = ws.data.connection;
        if (connection) runtime.sync.detach(connection);
      },
    },
  };
}

/**
 * Decides whether a connection comes from the local machine.
 *
 * Uses the real remote address from `server.requestIP()`; the hostname **must not** be
 * used: it comes from the request's Host header, and forging `Host: localhost` would
 * bypass authentication.
 *
 * **Reverse proxy**: behind a same-host nginx / Caddy the socket address is always
 * `127.0.0.1`, so public requests would be misclassified as local. Therefore any request
 * carrying a forwarding header is **not** treated as local — only the proxy knows the
 * real origin, and `X-Forwarded-For` itself is client-forgeable, so guessing is worse than
 * not trusting at all. Such deployments should configure `adminToken`.
 *
 * A missing remote address is also treated as untrusted (secure default).
 */
export function isLocalPeer(
  server: Pick<BunServerHandle, "requestIP">,
  request: Request,
  transport: "tcp" | "unix" = "tcp",
): boolean {
  const peer = server.requestIP?.(request);
  // A Unix socket yields no peer; it is only reachable by local processes (the dev Vite
  // proxy) and never exposed to the internet, so it counts as local. The forwarding-header
  // veto only applies to TCP — the "reverse proxy in front" threat model exists only for
  // TCP (nginx forwards with socket address 127.0.0.1), while a unix socket is by
  // definition connected from a trusted local proxy.
  if (!peer) return transport === "unix";
  // A forwarding header means a proxy sits in front, so the socket address no longer
  // represents the real origin.
  if (hasForwardingHeaders(request)) return false;
  if (!peer.address) return false;
  // IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`) must be recognized too.
  const address = peer.address.replace(/^::ffff:/, "");
  return isLocalHost(address);
}

/**
 * Whether the request went through a reverse proxy (carries any standard forwarding
 * header).
 *
 * Only used to **reject** the local classification, never to derive the real origin —
 * clients can forge these headers too.
 */
function hasForwardingHeaders(request: Request): boolean {
  return (
    request.headers.has("x-forwarded-for") ||
    request.headers.has("x-real-ip") ||
    request.headers.has("forwarded")
  );
}

/**
 * Normalizes a prefix into the `/xxx` form.
 *
 * Accepts `"v"` / `"/v"` / `"/v/"` and normalizes them to `/v`; an empty string is
 * returned unchanged.
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * Strips the prefix from the request path and returns a Request with the new path.
 *
 * Returns `null` when the prefix does not match. Only the pathname changes; method /
 * headers / body are preserved, so the kernel sees exactly what a direct request to the
 * original path would look like.
 */
function stripPrefix(request: Request, prefix: string): Request | null {
  const url = new URL(request.url);
  // Exact `/v` match, or anything starting with `/v/` (so `/version` is not mistaken for
  // a path under `/v`).
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  url.pathname = url.pathname.slice(prefix.length) || "/";
  return new Request(url, request);
}

/** API route prefixes, consistent with the Cloudflare `worker.ts`. */
function isApiPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_storage/") ||
    pathname.startsWith("/_http/") ||
    pathname === "/_http" ||
    pathname === "/_dashboard" ||
    pathname.startsWith("/_dashboard/") ||
    pathname === "/health"
  );
}
