/**
 * Bun 平台适配器：用 bun:sqlite 打开数据库、Bun.serve 监听 HTTP 和 WebSocket。
 *
 * 开发命令（vultro dev）与 Bun 产物的生产构建都复用这里的 startRuntimeServer。
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type { SqlDatabase, SqlStatement } from "@vultro/core";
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

/** 把 bun:sqlite 适配成 Core 的 SqlDatabase。 */
function createBunSqlDatabase(db: Database): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql): SqlStatement {
      const query = db.query(sql);
      const statement = (params: unknown[]): SqlStatement => ({
        bind: (...values: unknown[]) => statement([...params, ...values]),
        all: async <T = Record<string, unknown>>() =>
          query.all(...(params as never[])) as T[],
        get: async <T = Record<string, unknown>>() =>
          (query.get(...(params as never[])) as T | null) ?? null,
        run: async () => query.run(...(params as never[])),
      });
      return statement([]);
    },
    async exec(sql: string) {
      db.run(sql);
    },
    execSync<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      return db.query(sql).all(...(params as never[])) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      return db.transaction(callback).immediate();
    },
  };
}

/**
 * 启动 Bun.serve 服务；返回的 Promise 在收到退出信号并清理完成后 resolve。
 *
 * 启动阶段失败会关闭数据库 / 已装配组件并重新抛出异常。
 */
export async function startRuntimeServer(options: RuntimeServerOptions): Promise<void> {
  const { host, port, prefix, dbPath, dev } = options;
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  const sockets = new Map<
    object,
    {
      sync: RuntimeComponents["sync"];
      connection: import("@vultro/core").SyncConnection;
    }
  >();
  let components: RuntimeComponents | undefined;
  let closing = false;

  const notifyStopping = () => {
    try {
      options.onStopping?.();
    } catch {
      // 状态回调失败不能阻断 server / 数据库关闭。
    }
  };

  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    components = await createRuntimeComponents(options, createBunSqlDatabase(db));

    const server = Bun.serve<{ local: boolean }>({
      hostname: host,
      port,
      fetch: async (request, bunServer) => {
        const local = dev
          ? isLocalDevRequest(request, bunServer.requestIP(request)?.address)
          : false;
        const pathname = new URL(request.url).pathname;
        if (
          request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          components!.syncPathPattern.test(pathname)
        ) {
          if (bunServer.upgrade(request, { data: { local } })) return undefined;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }
        return await handleRuntimeHttp(components!, request, local);
      },
      websocket: {
        open(ws) {
          const connection = components!.sync.attach(
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            { local: ws.data?.local === true },
          );
          sockets.set(ws, { sync: components!.sync, connection });
        },
        message(ws, message) {
          const state = sockets.get(ws);
          if (!state) return;
          const text =
            typeof message === "string" ? message : new TextDecoder().decode(message);
          void state.sync.receive(state.connection, text);
        },
        close(ws) {
          const state = sockets.get(ws);
          if (state) {
            state.sync.detach(state.connection);
            sockets.delete(ws);
          }
        },
      },
    });

    const actualPort = server.port ?? port;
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
            (ws as { close(code?: number, reason?: string): void }).close(
              1001,
              "server stopped",
            );
          } catch {
            // 已断开
          }
        }
        sockets.clear();
        server.stop(true);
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
