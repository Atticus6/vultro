/** 平台无关的 Convex 运行时访问入口，Bun 与 Cloudflare 运行时共用。 */
import type { createHttpHandler, Engine, SyncEngine } from "@vultro/core";

/** 在某个执行环境里初始化的 Core 引擎与协议处理器。 */
export interface ConvexRuntimeState {
  engine: Engine;
  /** 处理 Convex HTTP API（/api/*、/_storage/* 等）。 */
  http: ReturnType<typeof createHttpHandler>;
  /** 处理 WebSocket 实时同步协议。 */
  sync: SyncEngine;
}

let runtime: ConvexRuntimeState | undefined;
let loader: (() => Promise<ConvexRuntimeState>) | undefined;
let loading: Promise<ConvexRuntimeState> | undefined;

/** 直接设置已启动的运行时（Bun/Nitro 插件启动时调用）。 */
export function setConvexRuntime(next: ConvexRuntimeState | undefined): void {
  runtime = next;
}

/** 仅当当前运行时仍属于指定实例时清除，避免旧实例关闭时清掉新实例。 */
export function clearConvexRuntime(expected: ConvexRuntimeState): void {
  if (runtime === expected) runtime = undefined;
}

/** 设置按需初始化器（Cloudflare Durable Object 第一次访问时初始化）。 */
export function setConvexRuntimeLoader(
  next: (() => Promise<ConvexRuntimeState>) | undefined,
): void {
  loader = next;
  loading = undefined;
}

/** 获取已经初始化好的运行时；尚未启动时抛错。 */
export function useConvexRuntime(): ConvexRuntimeState {
  if (!runtime) throw new Error("The Convex runtime has not started");
  return runtime;
}

/** 等待运行时可用；支持同步已就绪的 Bun 与异步懒初始化的 Cloudflare DO。 */
export async function waitForConvexRuntime(): Promise<ConvexRuntimeState> {
  if (runtime) return runtime;
  if (!loader) throw new Error("The Convex runtime has not started");
  loading ??= loader().then(
    (value) => {
      runtime = value;
      return value;
    },
    (error) => {
      // 初始化失败不缓存 rejected Promise，下次请求可重试。
      loading = undefined;
      throw error;
    },
  );
  return loading;
}
