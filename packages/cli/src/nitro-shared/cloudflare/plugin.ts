/// <reference path="../registry.d.ts" />
/** Cloudflare 运行时插件：捕获 DO state/env，并接入 alarm 定时任务。 */
import { definePlugin } from "nitro";
import { setConvexRuntimeLoader, waitForConvexRuntime } from "../state.ts";
import { createCloudflareRuntime, setCloudflareDurableContext } from "./runtime.ts";
import type { DurableObjectStateLike } from "./types.ts";

export default definePlugin((nitroApp) => {
  setConvexRuntimeLoader(createCloudflareRuntime);

  nitroApp.hooks.hook("cloudflare:durable:init", (_durable, { state, env }) => {
    const context = setCloudflareDurableContext(state, env);
    // 提前初始化引擎并让 DO 在响应返回后继续等待，首个请求无需重复等待。
    const stateLike = context.state as DurableObjectStateLike;
    stateLike.waitUntil?.(
      waitForConvexRuntime().catch((error) => {
        console.error(
          "[vultro] Failed to initialize the Cloudflare Convex runtime",
          error,
        );
      }),
    );
  });

  nitroApp.hooks.hook("cloudflare:durable:alarm", () => {
    // DO alarm：执行到期的 scheduled job；异步失败只记录日志。
    void waitForConvexRuntime()
      .then((runtime) => runtime.engine.runDueJobs())
      .catch((error) => {
        console.error("[vultro] Cloudflare Durable Object alarm failed", error);
      });
  });
});
