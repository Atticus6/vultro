/** Cloudflare Durable Object 内的 Convex WebSocket 同步入口。 */
import type { SyncConnection, SyncEngine } from "@vultro/core";
import { defineWebSocketHandler } from "nitro";
import { isLocalDevRequest } from "../dev-access.ts";
import { waitForConvexRuntime } from "../state.ts";

/** 从 DO WebSocket peer 获取客户端地址；Cloudflare DO 中 remoteAddress 可能为空。 */
function peerAddress(peer: {
  remoteAddress?: string;
  request?: Request;
}): string | undefined {
  if (peer.remoteAddress) return peer.remoteAddress;
  const headers = peer.request?.headers;
  const forwarded = headers?.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (
    headers?.get("cf-connecting-ip") ??
    headers?.get("x-real-ip") ??
    forwarded ??
    undefined
  );
}

// 每个 peer 保留自己的连接状态，关闭时从同步引擎移除订阅。
const connections = new WeakMap<
  object,
  { sync: SyncEngine; connection: SyncConnection }
>();

export default defineWebSocketHandler({
  async open(peer) {
    // 首次连接可能早于 cloudflare:durable:init 的运行时预热，等待同一初始化 Promise。
    const { sync } = await waitForConvexRuntime();
    const local = isLocalDevRequest(peer.request, peerAddress(peer));
    connections.set(peer, { sync, connection: sync.attach(peer, { local }) });
  },
  message(peer, message) {
    const state = connections.get(peer);
    return state?.sync.receive(state.connection, message.text());
  },
  close(peer) {
    const state = connections.get(peer);
    if (state) state.sync.detach(state.connection);
    connections.delete(peer);
  },
});
