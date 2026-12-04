import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ViteDevServer } from "vite";
import { WebSocketServer } from "ws";

/**
 * 把 Bun / Node 后端直接接进 Vite dev server。
 *
 * 参考 Nitro 的做法：不再启动子进程、不再监听 Unix socket，也不在每个
 * 请求上做一次 proxy。Vite 的 connect middleware 直接调用运行时的
 * `handle(request)`，WebSocket 升级复用 Vite 自己的 `httpServer`。
 */

/** 后端运行时中 Vite 开发集成需要的最小接口。 */
export interface ViteRuntimeLike {
  prefix: string;
  handle(request: Request, context?: { local?: boolean }): Promise<Response>;
  sync: {
    attach(
      socket: { send(data: string): void; close(code?: number, reason?: string): void },
      options?: { local?: boolean },
    ): unknown;
    receive(connection: unknown, data: string): Promise<void> | void;
    detach(connection: unknown): void;
  };
  close?(): Promise<void>;
}

export interface InstallRuntimeDevOptions {
  /** 当前运行时；重载期间会返回 undefined。 */
  getRuntime: () => ViteRuntimeLike | undefined;
  /** 是否由 Vultro 处理这个 pathname。 */
  shouldHandle: (pathname: string) => boolean;
  /** 运行时加载失败时的错误信息。 */
  getError: () => string | undefined;
}

/**
 * 安装 HTTP middleware 与 WebSocket upgrade 监听。
 *
 * 只安装一次；运行时重载时通过 `getRuntime()` 拿到最新实例。
 */
export function installRuntimeDev(
  devServer: ViteDevServer,
  options: InstallRuntimeDevOptions,
): () => void {
  devServer.middlewares.use((request, response, next) => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    if (!options.shouldHandle(pathname)) {
      next();
      return;
    }
    const runtime = options.getRuntime();
    if (!runtime) {
      response.statusCode = 503;
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end(options.getError() ?? "Vultro runtime is not ready");
      return;
    }
    void handleNodeRequest(runtime, request, response).catch((error) => {
      if (!response.headersSent) {
        response.statusCode = 500;
        response.setHeader("content-type", "text/plain; charset=utf-8");
      }
      response.end(
        `Vultro runtime error: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  });

  const webSockets = new WebSocketServer({ noServer: true });
  const onUpgrade = (
    request: IncomingMessage,
    socket: import("node:net").Socket,
    head: Buffer,
  ): void => {
    const pathname = (request.url ?? "/").split("?")[0] ?? "/";
    if (!options.shouldHandle(pathname) || !pathname.endsWith("/sync")) return;
    const runtime = options.getRuntime();
    if (!runtime) {
      socket.destroy();
      return;
    }

    webSockets.handleUpgrade(request, socket, head, (ws) => {
      const connection = runtime.sync.attach(
        {
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
        },
        { local: isLocalRequest(request) },
      );
      ws.on("message", (data) => {
        void runtime.sync.receive(connection, data.toString());
      });
      ws.on("close", () => runtime.sync.detach(connection));
      ws.on("error", () => runtime.sync.detach(connection));
    });
  };

  devServer.httpServer?.on("upgrade", onUpgrade);
  return () => {
    devServer.httpServer?.off("upgrade", onUpgrade);
    webSockets.close();
  };
}

/** 把一个 Node IncomingMessage 交给 runtime.handle，并写回 ServerResponse。 */
async function handleNodeRequest(
  runtime: ViteRuntimeLike,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const fetchRequest = toFetchRequest(request, runtime.prefix);
  if (!fetchRequest) {
    response.statusCode = 404;
    response.end("Not found");
    return;
  }
  const result = await runtime.handle(fetchRequest, {
    local: isLocalRequest(request),
  });
  response.statusCode = result.status;
  result.headers.forEach((value, key) => response.setHeader(key, value));
  if (!result.body) {
    response.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const body = Readable.fromWeb(result.body as never);
    body.on("error", reject);
    response.on("finish", resolve);
    body.pipe(response);
  });
}

/** Node 请求 → Web 标准 Request；与 packages/runtime-node 的处理保持一致。 */
function toFetchRequest(request: IncomingMessage, prefix: string): Request | null {
  const url = new URL(
    request.url ?? "/",
    `http://${request.headers.host ?? "localhost"}`,
  );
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

/** 与 packages/runtime-node 相同：转发头 / 非本机地址都视为外部请求。 */
function isLocalRequest(request: IncomingMessage): boolean {
  if (
    request.headers["x-forwarded-for"] ||
    request.headers["x-real-ip"] ||
    request.headers.forwarded
  ) {
    return false;
  }
  const address = request.socket.remoteAddress ?? "";
  if (!address) return true;
  const normalized = address.replace(/^::ffff:/, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}
