/// <reference path="./virtual.d.ts" />
/// <reference path="../vite/config.d.ts" />
/**
 * Cloudflare Durable Object 运行时：在单个 DO 内直接启动 Core Engine 与 SyncEngine，
 * 不依赖 Nitro。HTTP 与 WebSocket 请求都由 VultroDurableObject 处理。
 */
import registry from "virtual:vultro-convex-registry";
import {
  convexAuthOptions,
  createHttpHandler,
  Engine,
  SyncEngine,
  type SyncConnection,
} from "../index.ts";
import { adaptConvexFunctions } from "./convex-functions.ts";
import { isLocalDevRequest } from "./dev-access.ts";
import { R2KeyValueStore } from "./r2.ts";
import { createDurableObjectSqlDatabase } from "./sqlite.ts";
import type {
  CloudflareEnvLike,
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  R2BucketLike,
  SyncSocketLike,
} from "./types.ts";

interface VultroRuntime {
  engine: Engine;
  http: ReturnType<typeof createHttpHandler>;
  sync: SyncEngine;
}

function readEnv(
  env: CloudflareEnvLike,
  key: string,
  fallbackKey?: string,
): string | undefined {
  const value = env[key] ?? (fallbackKey ? env[fallbackKey] : undefined);
  if (typeof value === "string" && value.length > 0) return value;
  return undefined;
}

function looksLikeR2(value: unknown): value is R2BucketLike {
  if (!value || typeof value !== "object") return false;
  const bucket = value as Record<string, unknown>;
  return (
    typeof bucket.get === "function" &&
    typeof bucket.put === "function" &&
    typeof bucket.list === "function"
  );
}

function resolveR2(env: CloudflareEnvLike): R2BucketLike {
  const preferred = env.VULTRO_R2 ?? env.R2 ?? env.FILES;
  if (preferred) return preferred;
  for (const value of Object.values(env)) {
    if (looksLikeR2(value)) return value;
  }
  throw new Error(
    "Missing R2 binding. Configure VULTRO_R2 or another R2 bucket binding.",
  );
}

/** Cloudflare 环境中基于 Durable Object SQLite 与 R2 的 Convex 兼容后端。 */
export class VultroDurableObject {
  private runtimePromise: Promise<VultroRuntime> | undefined;
  private readonly connections = new WeakMap<
    object,
    { sync: SyncEngine; connection: SyncConnection }
  >();

  constructor(
    private readonly state: DurableObjectStateLike,
    private readonly env: CloudflareEnvLike,
  ) {}

  private createRuntime(): Promise<VultroRuntime> {
    this.runtimePromise ??= (async () => {
      const storage = this.state.storage;
      const database = createDurableObjectSqlDatabase(storage);
      const kv = new R2KeyValueStore(resolveR2(this.env));
      const adminToken = readEnv(
        this.env,
        "CONVEX_ADMIN_TOKEN",
        "VULTRO_ADMIN_TOKEN",
      );
      const deploymentUrl = readEnv(
        this.env,
        "CONVEX_URL",
        "VULTRO_DEPLOYMENT_URL",
      );
      const engine = await Engine.create({
        ...adaptConvexFunctions(registry),
        prefix: registry.prefix,
        database,
        kv,
        convexAuth: convexAuthOptions(
          readEnv(this.env, "VULTRO_AUTH_PRIVATE_KEY"),
          readEnv(this.env, "CONVEX_CLOUD_URL"),
        ),
        ...(adminToken ? { adminToken } : {}),
        ...(deploymentUrl ? { deploymentUrl } : {}),
        timer: {
          schedule: (at) => storage.setAlarm(at),
          clear: () => {
            void storage.deleteAlarm();
          },
        },
      });
      const sync = new SyncEngine({
        engine,
        ...(adminToken ? { adminToken } : {}),
      });
      return { engine, http: createHttpHandler(engine), sync };
    })().catch((error: unknown) => {
      this.runtimePromise = undefined;
      throw error;
    });
    return this.runtimePromise;
  }

  private peerAddress(request: Request): string | undefined {
    return (
      request.headers.get("cf-connecting-ip") ??
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    );
  }

  private handleWebSocket(request: Request, runtime: VultroRuntime): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const socket: SyncSocketLike = {
      send: (data) => server.send(data),
      close: (code, reason) => server.close(code, reason),
    };
    const local = isLocalDevRequest(request, this.peerAddress(request));
    const connection = runtime.sync.attach(socket, { local });
    const state = { sync: runtime.sync, connection };
    this.connections.set(server, state);
    server.addEventListener("message", (event) => {
      void runtime.sync.receive(connection, String(event.data ?? ""));
    });
    const detach = () => {
      state.sync.detach(state.connection);
      this.connections.delete(server);
    };
    server.addEventListener("close", detach);
    server.addEventListener("error", detach);
    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(request: Request): Promise<Response> {
    const runtime = await this.createRuntime();
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.handleWebSocket(request, runtime);
    }
    return runtime.http(request, {
      local: isLocalDevRequest(request, this.peerAddress(request)),
    });
  }

  async alarm(): Promise<void> {
    const runtime = await this.createRuntime();
    await runtime.engine.runDueJobs();
  }
}

/** 在 Worker 入口把 /convex 前缀请求转发到 Durable Object。 */
export async function handleVultroRequest(
  request: Request,
  namespace: DurableObjectNamespaceLike,
): Promise<Response> {
  const id = namespace.idFromName("server");
  return namespace.get(id).fetch(request);
}

export type { CloudflareEnvLike, DurableObjectStateLike };
