import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebSocketServer } from "ws";
import type { NodeRuntime } from "./runtime.ts";

/**
 * Node HTTP / WebSocket shell.
 *
 * Consistent with the Bun version: `runtime.handle(request, { local })` serves the HTTP
 * API and `runtime.sync` serves the `/api/<version>/sync` WebSocket. Page assets are
 * served from the build output `dist/client` (the build entry points staticDir there).
 */

/** Options for `createNodeServer`. */
export interface NodeServerOptions {
  /** TCP port; mutually exclusive with `unix`. */
  port?: number;
  /** Listen address; defaults to `0.0.0.0`. */
  hostname?: string;
  /** Unix socket path; used in dev mode when sharing the port with Vite. */
  unix?: string;
  /** Static asset directory (the dist/client build output); only the API is served when omitted. */
  staticDir?: string;
}

/** A started Node server. */
export interface NodeServer {
  server: ReturnType<typeof createServer>;
  close(): Promise<void>;
}

/** Creates and starts the Node server. */
export async function createNodeServer(
  runtime: NodeRuntime,
  options: NodeServerOptions = {},
): Promise<NodeServer> {
  const server = createServer((request, response) => {
    void handleHttp(runtime, options, request, response);
  });

  const webSockets = attachWebSockets(server, runtime);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    if (options.unix) {
      server.listen(options.unix, () => resolveListen());
    } else {
      server.listen(options.port ?? 3000, options.hostname ?? "0.0.0.0", () =>
        resolveListen(),
      );
    }
  });

  return {
    server,
    async close() {
      webSockets.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await runtime.close();
    },
  };
}

/** Handles a plain HTTP request: the runtime first, then the static assets. */
async function handleHttp(
  runtime: NodeRuntime,
  options: NodeServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const fetchRequest = toFetchRequest(request, runtime.prefix);
    if (!fetchRequest) {
      if (
        options.staticDir &&
        (await serveStatic(request, response, options.staticDir))
      ) {
        return;
      }
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    const result = await runtime.handle(fetchRequest, {
      local: isLocalRequest(request),
    });

    if (result.status === 404 && options.staticDir) {
      const served = await serveStatic(request, response, options.staticDir);
      if (served) return;
    }

    response.statusCode = result.status;
    result.headers.forEach((value, key) => response.setHeader(key, value));
    if (!result.body) {
      response.end();
      return;
    }
    await pipeline(Readable.fromWeb(result.body as never), response);
  } catch (error) {
    if (!response.headersSent) {
      response.statusCode = 500;
      response.setHeader("content-type", "text/plain; charset=utf-8");
    }
    response.end(
      `Vultro node runtime error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** Hands a Node WebSocket upgrade request to `SyncEngine`. */
function attachWebSockets(
  server: ReturnType<typeof createServer>,
  runtime: NodeRuntime,
): WebSocketServer {
  const webSockets = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "localhost"}`,
    ).pathname;
    // Only the Convex client's sync endpoint needs a WebSocket.
    if (!pathname.endsWith("/sync")) {
      socket.destroy();
      return;
    }

    webSockets.handleUpgrade(request, socket, head, (ws) => {
      const connection = runtime.sync.attach(
        {
          send: (data: string) => ws.send(data),
          close: (code?: number, reason?: string) => ws.close(code, reason),
        },
        { local: isLocalRequest(request) },
      );
      ws.on("message", (data) => {
        void runtime.sync.receive(connection, data.toString());
      });
      ws.on("close", () => runtime.sync.detach(connection));
      ws.on("error", () => runtime.sync.detach(connection));
    });
  });

  return webSockets;
}

/** Node request -> Web standard Request. */
function toFetchRequest(request: IncomingMessage, prefix: string): Request | null {
  const url = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "localhost"}`,
  );
  // Same as the Bun handler: strip the route prefix first, then hand it to the kernel
  // (the kernel only knows /api/...).
  if (prefix) {
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      return null;
    }
    url.pathname = url.pathname.slice(prefix.length) || "/";
  }
  const method = request.method ?? "GET";
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }

  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(request) as unknown as ReadableStream;
    init.duplex = "half";
  }
  return new Request(url, init);
}

/** Decides whether the request is local (same forwarding-header rules as the Bun handler). */
function isLocalRequest(request: IncomingMessage): boolean {
  if (
    request.headers["x-forwarded-for"] ||
    request.headers["x-real-ip"] ||
    request.headers.forwarded
  ) {
    return false;
  }
  const address = request.socket.remoteAddress ?? "";
  // A Unix socket has no remoteAddress (it can only come from a local proxy such as Vite dev).
  if (!address) return true;
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

/** Static files / SPA fallback; returns false when nothing matched. */
async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  staticDir: string,
): Promise<boolean> {
  if (request.method !== "GET" && request.method !== "HEAD") return false;

  const pathname = decodeURIComponent(
    new URL(request.url ?? "/", "http://localhost").pathname,
  );
  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relativePath.includes("..")) return false;

  const filePath = resolve(staticDir, relativePath);
  if (isFile(filePath)) {
    response.statusCode = 200;
    response.setHeader("content-type", contentTypeOf(filePath));
    if (request.method === "HEAD") {
      response.end();
    } else {
      await pipeline(createReadStream(filePath), response);
    }
    return true;
  }

  // SPA fallback: unknown paths all return index.html.
  const indexFile = join(staticDir, "index.html");
  if (!isFile(indexFile)) return false;
  response.statusCode = 200;
  response.setHeader("content-type", "text/html; charset=utf-8");
  if (request.method === "HEAD") {
    response.end();
  } else {
    await pipeline(createReadStream(indexFile), response);
  }
  return true;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Minimal MIME table; covering the common Vite outputs is enough. */
function contentTypeOf(filePath: string): string {
  switch (extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}
