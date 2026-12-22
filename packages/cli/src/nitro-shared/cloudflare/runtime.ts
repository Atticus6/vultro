/**
 * Cloudflare Workers 运行时：在 Nitro 内置的 $DurableObject 里创建 Core 引擎。
 *
 * Worker isolate 不直接访问 DO SQLite / R2，因此：
 * - HTTP 请求在 Worker 入口转发到 $DurableObject（实例名 "server"）；
 * - WebSocket 升级由 Nitro cloudflare 运行时转发到同一个 DO；
 * - 插件通过 cloudflare:durable:init 拿到 DO state/env，再用 DO SQLite + R2
 *   初始化 Engine；首次 HTTP / WebSocket 请求会 await 同一份初始化 Promise。
 */
import { createHttpHandler, convexAuthOptions, Engine, SyncEngine } from "@vultro/core";
import registry from "#vultro/convex-registry";
import { adaptConvexFunctions } from "../convex-functions.ts";
import type { ConvexRuntimeState } from "../state.ts";
import { R2KeyValueStore } from "./r2.ts";
import { createDurableObjectSqlDatabase } from "./sqlite.ts";
import type {
  CloudflareEnvLike,
  CloudflareRequestInfo,
  DurableObjectStateLike,
  DurableObjectStorageLike,
} from "./types.ts";

/** 与 Nitro crossws 适配器约定的 DO 实例名。 */
export const CLOUDFLARE_DO_INSTANCE = "server";

export interface CloudflareDurableContext {
  state: DurableObjectStateLike;
  env: CloudflareEnvLike;
}

let durableContext: CloudflareDurableContext | undefined;
let resolveDurableContext: ((context: CloudflareDurableContext) => void) | undefined;
const contextReady = new Promise<CloudflareDurableContext>((resolve) => {
  resolveDurableContext = resolve;
});
let contextResolved = false;

/** 记录 Nitro 的 cloudflare:durable:init hook 传入的 DO state 与 env。 */
export function setCloudflareDurableContext(
  state: unknown,
  env: unknown,
): CloudflareDurableContext {
  const context: CloudflareDurableContext = {
    state: state as DurableObjectStateLike,
    env: env as CloudflareEnvLike,
  };
  durableContext = context;
  if (!contextResolved) {
    contextResolved = true;
    resolveDurableContext?.(context);
  }
  return context;
}

/** 读取环境变量：优先 Cloudflare binding/env，再兼容 process.env。 */
function readEnv(
  env: CloudflareEnvLike,
  key: string,
  fallbackKey?: string,
): string | undefined {
  const fromCf = env[key] ?? (fallbackKey ? env[fallbackKey] : undefined);
  if (typeof fromCf === "string" && fromCf.length > 0) return fromCf;
  const fromProcess =
    process.env[key] ?? (fallbackKey ? process.env[fallbackKey] : undefined);
  return typeof fromProcess === "string" && fromProcess.length > 0
    ? fromProcess
    : undefined;
}

/** 判断一个 env 值是否具备 R2Bucket 的基本方法。 */
function looksLikeR2Bucket(
  value: unknown,
): value is NonNullable<CloudflareEnvLike["VULTRO_R2"]> {
  if (!value || typeof value !== "object") return false;
  const bucket = value as Record<string, unknown>;
  return (
    typeof bucket.get === "function" &&
    typeof bucket.put === "function" &&
    typeof bucket.list === "function"
  );
}

/** 寻找 R2 binding：默认 VULTRO_R2，同时兼容 R2 / FILES 或自定义绑定名。 */
function resolveR2(env: CloudflareEnvLike) {
  const preferred = env.VULTRO_R2 ?? env.R2 ?? env.FILES;
  if (preferred) return preferred;
  // 允许用户在 wrangler 中使用自定义 binding 名称（例如 FILES_R2）。
  for (const value of Object.values(env)) {
    if (looksLikeR2Bucket(value)) return value;
  }
  throw new Error(
    "Missing R2 binding. Configure VULTRO_R2 or another R2 bucket binding in Wrangler.",
  );
}

/** 初始化 Cloudflare 运行时；只执行一次（失败时由 state.ts 清理后可重试）。 */
export async function createCloudflareRuntime(): Promise<ConvexRuntimeState> {
  const { state, env } = durableContext ?? (await contextReady);
  const storage: DurableObjectStorageLike = state.storage;
  const database = createDurableObjectSqlDatabase(storage);
  const kv = new R2KeyValueStore(resolveR2(env));
  const adminToken = readEnv(env, "CONVEX_ADMIN_TOKEN", "VULTRO_ADMIN_TOKEN");
  const deploymentUrl = readEnv(env, "CONVEX_URL", "VULTRO_DEPLOYMENT_URL");
  const engine = await Engine.create({
    ...adaptConvexFunctions(registry),
    prefix: registry.prefix,
    database,
    kv,
    convexAuth: convexAuthOptions(
      readEnv(env, "VULTRO_AUTH_PRIVATE_KEY"),
      readEnv(env, "CONVEX_CLOUD_URL"),
    ),
    ...(adminToken ? { adminToken } : {}),
    ...(deploymentUrl ? { deploymentUrl } : {}),
    // DO alarm 驱动定时任务：进程被回收后 Cloudflare 仍会唤醒 DO。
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
}

/** 读取 Nitro cloudflare 运行时挂在 Request 上的 env/context。 */
export function cloudflareRequestInfo(
  request: Request,
): CloudflareRequestInfo | undefined {
  const runtime = (
    request as Request & {
      runtime?: { cloudflare?: CloudflareRequestInfo };
    }
  ).runtime;
  return runtime?.cloudflare;
}

/** 当前请求是否已经位于 Durable Object 内（ctx.storage 存在）。 */
export function isDurableObjectRequest(info: CloudflareRequestInfo): boolean {
  const context = info.context as { storage?: { sql?: unknown } } | undefined;
  return Boolean(context && context.storage && context.storage.sql);
}
