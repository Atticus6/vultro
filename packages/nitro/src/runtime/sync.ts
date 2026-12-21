/** 把 Nitro WebSocket 连接接入 Core 的 Convex 实时同步协议。 */
import type { SyncConnection, SyncEngine } from "@vultro/core";
import { defineWebSocketHandler } from "nitro";
import { isLocalDevRequest } from "@vultro/cli/nitro-shared/dev-access";
import { useConvexRuntime } from "@vultro/cli/nitro-shared/state";

// 每个 peer 保留自己的连接状态，关闭时从同步引擎移除订阅。
const connections = new WeakMap<
  object,
  { sync: SyncEngine; connection: SyncConnection }
>();

export default defineWebSocketHandler({
  open(peer) {
    const { sync } = useConvexRuntime();
    const local = isLocalDevRequest(peer.request, peer.remoteAddress);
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
