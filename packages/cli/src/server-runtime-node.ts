/**
 * Node 平台适配器：用 node:sqlite 打开数据库、node:http 监听 HTTP、
 * ws 接管 WebSocket 同步。用于 vultro build --runtime node 的产物。
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqlDatabase, SqlStatement, SyncConnection } from "@vultro/core";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  createRuntimeComponents,
  displayHost,
  handleRuntimeHttp,
  isLocalDevRequest,
  type RuntimeComponents,
  type RuntimeRegistry,
  type RuntimeServerOptions,
} from "./server-runtime-common.ts";

export type { RuntimeRegistry, RuntimeServerOptions };

/** Node sqlite 只接受原始 SQL 值，这里把 boolean/undefined 规整一下。 */
function normalizeSqlParam(
  value: unknown,
): null | number | bigint | string | Uint8Array {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as null | number | bigint | string | Uint8Array;
}

/** 把 Node 的 DatabaseSync 适配成 Core 的 SqlDatabase。 */
function createNodeSqlDatabase(db: DatabaseSync): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql): SqlStatement {
      const statement = (params: unknown[]): SqlStatement => ({
        bind: (...values: unknown[]) => statement([...params, ...values]),
        all: async <T = Record<string, unknown>>() => {
          const bound = params.map(normalizeSqlParam);
          return db.prepare(sql).all(...bound) as T[];
        },
        get: async <T = Record<string, unknown>>() => {
          const bound = params.map(normalizeSqlParam);
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        run: async () => {
          const bound = params.map(normalizeSqlParam);
          return db.prepare(sql).run(...bound);
        },
      });
      return statement([]);
    },
    async exec(sql: string) {
      db.exec(sql);
    },
    execSync<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      const bound = params.map(normalizeSqlParam);
      return db.prepare(sql).all(...bound) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 事务可能已回滚
        }
        throw error;
      }
    },
  };
}

/** 把 Node IncomingHttpHeaders 转成 Fetch Headers。 */
function toWebHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) result.append(name, item);
    } else {
      result.set(name, value);
    }
  }
  return result;
}

/** 读取请求体为 Buffer；GET/HEAD 无请求体。 */
async function readRequestBody(req: IncomingMessage): Promise<Buffer | null> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (typeof chunk === "string") chunks.push(Buffer.from(chunk));
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    else chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
}

/** 把 Fetch Response 写回 Node ServerResponse。 */
async function sendNodeResponse(
  res: ServerResponse,
  response: Response,
  method: string | undefined,
): Promise<void> {
  res.statusCode = response.status;
  if (response.statusText) res.statusMessage = response.statusText;
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie" && setCookies.length > 0) return;
    res.setHeader(key, value);
  });
  if (setCookies.length > 0) res.setHeader("set-cookie", setCookies);

  if (method === "HEAD" || response.body === null) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(value)) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  res.end();
}

/** 把 ws 收到的 RawData 统一转成文本。 */
function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * 启动 Node HTTP 服务；返回的 Promise 在收到退出信号并清理完成后 resolve。
 */
export async function startRuntimeServer(options: RuntimeServerOptions): Promise<void> {
  const { host, port, prefix, dbPath, dev } = options;
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  const sockets = new Map<
    object,
    { sync: RuntimeComponents["sync"]; connection: SyncConnection }
  >();
  let components: RuntimeComponents | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let closing = false;

  const notifyStopping = () => {
    try {
      options.onStopping?.();
    } catch {
      // 状态回调失败不能阻断关闭。
    }
  };

  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    components = await createRuntimeComponents(options, createNodeSqlDatabase(db));
    const activeComponents = components;

    const httpServer = createServer((req, res) => {
      void (async () => {
        try {
          const hostHeader = req.headers.host ?? "localhost";
          const url = new URL(req.url ?? "/", `http://${hostHeader}`);
          const headers = toWebHeaders(req.headers);
          const body = await readRequestBody(req);
          const init: RequestInit = {
            method: req.method ?? "GET",
            headers,
          };
          if (body !== null && body.byteLength > 0) {
            init.body = new Uint8Array(body);
          }
          const request = new Request(url.href, init);
          const local = dev
            ? isLocalDevRequest(request, req.socket.remoteAddress)
            : false;
          const response = await handleRuntimeHttp(activeComponents, request, local);
          await sendNodeResponse(res, response, req.method);
        } catch (error) {
          console.error("[vultro] node request failed:", error);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                status: "error",
                errorMessage: error instanceof Error ? error.message : String(error),
              }),
            );
          } else {
            res.end();
          }
        }
      })();
    });
    httpServer.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    server = httpServer;

    const wss = new WebSocketServer({ noServer: true });
    httpServer.on("upgrade", (req, socket, head) => {
      try {
        const url = new URL(
          req.url ?? "/",
          `http://${req.headers.host ?? "localhost"}`,
        );
        if (!activeComponents.syncPathPattern.test(url.pathname)) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          const request = new Request(url.href, {
            headers: toWebHeaders(req.headers),
          });
          const local = dev
            ? isLocalDevRequest(request, req.socket.remoteAddress)
            : false;
          const connection = activeComponents.sync.attach(
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            { local },
          );
          sockets.set(ws, {
            sync: activeComponents.sync,
            connection,
          });
          ws.on("message", (data: RawData) => {
            const state = sockets.get(ws);
            if (!state) return;
            void state.sync.receive(state.connection, rawDataToString(data));
          });
          ws.on("close", () => {
            const state = sockets.get(ws);
            if (state) {
              state.sync.detach(state.connection);
              sockets.delete(ws);
            }
          });
          ws.on("error", () => {
            const state = sockets.get(ws);
            if (state) {
              state.sync.detach(state.connection);
              sockets.delete(ws);
            }
          });
        });
      } catch {
        socket.destroy();
      }
    });

    const actualPort = await new Promise<number>((resolveListen, reject) => {
      const onError = (error: Error) => reject(error);
      httpServer.once("error", onError);
      httpServer.listen(port, host, () => {
        httpServer.off("error", onError);
        const address = httpServer.address();
        resolveListen(address && typeof address === "object" ? address.port : port);
      });
    });

    const url = `http://${displayHost(host)}:${actualPort}${prefix}`.replace(
      /\/+$/,
      "",
    );
    options.onListening?.({ url, host, port: actualPort });

    await new Promise<void>((resolveDone) => {
      const close = async (): Promise<void> => {
        if (closing) return;
        closing = true;
        notifyStopping();
        for (const ws of sockets.keys()) {
          try {
            (ws as WebSocket).close(1001, "server stopped");
          } catch {
            // 已断开
          }
        }
        sockets.clear();
        wss.close();
        await new Promise<void>((resolveClose) => {
          httpServer.close(() => resolveClose());
          httpServer.closeAllConnections?.();
        });
        await components?.closeShared();
        db.close();
        resolveDone();
      };
      const onSignal = (): void => {
        void close();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    });
  } catch (error) {
    notifyStopping();
    await components?.closeShared().catch(() => undefined);
    try {
      db.close();
    } catch {
      // 数据库可能已关闭
    }
    throw error;
  }
}
