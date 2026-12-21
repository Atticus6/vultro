/** Cloudflare Worker HTTP 入口：把 Convex 协议请求转发到 $DurableObject。 */
import { defineHandler } from "nitro";
import { getRequestIP } from "nitro/h3";
import { isLocalDevRequest } from "../dev-access.ts";
import { waitForConvexRuntime } from "../state.ts";
import {
  CLOUDFLARE_DO_INSTANCE,
  cloudflareRequestInfo,
  isDurableObjectRequest,
} from "./runtime.ts";

export default defineHandler(async (event) => {
  const info = cloudflareRequestInfo(event.req);
  if (!info?.env) {
    throw new Error("当前请求不在 Cloudflare Workers 运行时中");
  }

  // 已进入 DO：直接交给同一实例内的 Core HTTP 处理器。
  if (isDurableObjectRequest(info)) {
    const runtime = await waitForConvexRuntime();
    return runtime.http(event.req, {
      local: isLocalDevRequest(event.req, getRequestIP(event)),
    });
  }

  // Worker isolate：转发到 Nitro 内置的 $DurableObject（与 WebSocket 使用同一实例）。
  const binding = info.env.$DurableObject;
  if (!binding) {
    throw new Error(
      "未找到 $DurableObject binding：请确认 Nitro 的 Cloudflare preset 已生成 durable_objects 配置",
    );
  }
  const stub = binding.get(binding.idFromName(CLOUDFLARE_DO_INSTANCE));
  return stub.fetch(event.req);
});
