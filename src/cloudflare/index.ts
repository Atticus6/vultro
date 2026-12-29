/// <reference path="./virtual.d.ts" />
/// <reference path="../vite/config.d.ts" />
/**
 * Cloudflare Durable Object 运行时：在单个 DO 内直接启动 Core Engine 与 SyncEngine，
 * 不依赖 Nitro。HTTP 与 WebSocket 请求都由 VultroDurableObject 处理。
 */
import type {
  DurableObjectNamespace,
  DurableObjectState,
  R2Bucket,
  Request as WorkerRequest,
  Response as WorkerResponse,
  ResponseInit as WorkerResponseInit,
  WebSocketPair as WorkerWebSocketPair,
} from "@cloudflare/workers-types";
import { ConvexHttpClient } from "convex/browser";
import registry from "virtual:vultro-convex-registry";
import {
  convexAuthOptions,
  createHttpHandler,
  Engine,
  SyncEngine,
  type SyncConnection,
  type SyncSocket,
} from "../index.ts";
import {
  fillPrefix,
  matchPrefix,
  objectName,
  parsePrefix,
} from "../routing.ts";
import { adaptConvexFunctions } from "./convex-functions.ts";
import { isLocalDevRequest } from "./dev-access.ts";
import { R2KeyValueStore } from "./r2.ts";
import { createDurableObjectSqlDatabase } from "./sqlite.ts";
import type { CloudflareEnvLike } from "./types.ts";

const pathParams = parsePrefix(registry.prefix);
const hasPathParams = pathParams.length > 0;
const PREFIX_STORAGE_KEY = "vultro:mount-prefix";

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

function looksLikeR2(value: unknown): value is R2Bucket {
  if (!value || typeof value !== "object") return false;
  const bucket = value as Record<string, unknown>;
  return (
    typeof bucket.get === "function" &&
    typeof bucket.put === "function" &&
    typeof bucket.list === "function"
  );
}

function resolveR2(env: CloudflareEnvLike): R2Bucket {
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
    private readonly state: DurableObjectState,
    private readonly env: CloudflareEnvLike,
  ) {}

  private createRuntime(requestPrefix?: string): Promise<VultroRuntime> {
    this.runtimePromise ??= (async () => {
      const storage = this.state.storage;
      let prefix = registry.prefix;
      if (hasPathParams) {
        // Alarm 唤醒的实例没有请求 URL，必须先从 DO 存储恢复实际挂载路径。
        const stored = await storage.get<string>(PREFIX_STORAGE_KEY);
        if (stored === undefined && requestPrefix !== undefined) {
          await storage.put(PREFIX_STORAGE_KEY, requestPrefix);
        }
        prefix = stored ?? requestPrefix ?? "";
        if (!prefix)
          throw new Error("Vultro instance has no resolved mount prefix");
      }
      const database = createDurableObjectSqlDatabase(storage);
      // 多实例共享一个 R2 bucket，但文件与上传令牌必须与 SQLite 一起隔离。
      const storagePrefix =
        hasPathParams || registry.namespace
          ? `vultro/${this.state.id.toString()}/`
          : "";
      const kv = new R2KeyValueStore(resolveR2(this.env), storagePrefix);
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
        prefix,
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
    // 使用 workerd 的全局构造器，只导入类型以免污染浏览器的 DOM 全局声明。
    const Pair = Reflect.get(
      globalThis,
      "WebSocketPair",
    ) as typeof WorkerWebSocketPair;
    const pair = new Pair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const socket: SyncSocket = {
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
    const upgrade = {
      status: 101,
      webSocket: client,
    } satisfies WorkerResponseInit;
    // WebSocket 升级是 workerd 扩展，普通 DOM ResponseInit 不含这个字段。
    const UpgradeResponse = Response as unknown as typeof WorkerResponse;
    return new UpgradeResponse(null, upgrade) as unknown as Response;
  }

  async fetch(request: Request): Promise<Response> {
    const match = hasPathParams
      ? matchPrefix(registry.prefix, new URL(request.url).pathname)
      : undefined;
    if (hasPathParams && !match)
      return new Response("Invalid Vultro mount path", { status: 404 });
    const runtime = await this.createRuntime(match?.prefix);
    if (match && match.prefix !== runtime.engine.prefix) {
      return new Response("Vultro instance does not match mount path", {
        status: 404,
      });
    }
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

/** Worker 可使用的类型化 Convex 调用接口。 */
export type EngineProxy = Pick<
  ConvexHttpClient,
  "query" | "mutation" | "action"
>;

/**
 * 创建指向既有 Durable Object 的调用代理。静态挂载可省略实例参数；
 * `/convex/:id` 可传入 ID 字符串或 `{ id }`，其他模板传入同名参数对象。
 * 缺少必填参数或值非法时同步抛错。代理只执行公开函数，宿主应先校验实例访问权。
 */
export function getEngine(
  namespace: DurableObjectNamespace,
  instance?: string | Record<string, string>,
): EngineProxy {
  if (
    typeof instance === "string" &&
    (pathParams.length !== 1 || pathParams[0] !== "id")
  ) {
    throw new Error(
      "A string Vultro instance ID requires exactly one :id path parameter",
    );
  }
  if (!hasPathParams && instance !== undefined) {
    throw new Error(
      "A static Vultro mount does not accept instance parameters",
    );
  }
  const params =
    typeof instance === "string" ? { id: instance } : (instance ?? {});
  const prefix = fillPrefix(registry.prefix, params, pathParams);
  const match = matchPrefix(registry.prefix, prefix);
  if (!match) throw new Error("Invalid Vultro mount path");
  const stub = getVultroStub(namespace, match.params);
  const client = new ConvexHttpClient(`https://vultro.internal${prefix}`, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    // URL 只供 Convex SDK 组装协议路径，不对外发起网络请求，也不触发本地免密管理权限。
    fetch: Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        stub.fetch(
          new Request(input, init) as unknown as WorkerRequest,
        ) as unknown as Promise<Response>,
      { preconnect() {} },
    ),
  });
  return {
    query: client.query.bind(client),
    mutation: client.mutation.bind(client),
    action: client.action.bind(client),
  };
}

/** HTTP 转发与 Engine 代理必须选中完全相同的实例。 */
function getVultroStub(
  namespace: DurableObjectNamespace,
  params: Record<string, string>,
) {
  return namespace.get(
    namespace.idFromName(objectName(registry.namespace, params)),
  );
}

/** 匹配并转发 Convex 请求；未匹配时返回 undefined，让宿主继续处理页面或其他 API。 */
export function routeVultroRequest(
  request: Request,
  namespace: DurableObjectNamespace,
): Promise<Response> | undefined {
  const match = matchPrefix(registry.prefix, new URL(request.url).pathname);
  if (!match) return undefined;
  return getVultroStub(namespace, match.params).fetch(
    request as unknown as WorkerRequest,
  ) as unknown as Promise<Response>;
}

/** 转发已确定属于 Convex 的请求；如果路径未提供所需参数，返回 404。 */
export async function handleVultroRequest(
  request: Request,
  namespace: DurableObjectNamespace,
): Promise<Response> {
  return (
    routeVultroRequest(request, namespace) ??
    new Response("Invalid Vultro mount path", { status: 404 })
  );
}

export type { CloudflareEnvLike };
/** 兼容旧入口名称，实际类型由 Cloudflare 提供。 */
export type DurableObjectStateLike = DurableObjectState;
