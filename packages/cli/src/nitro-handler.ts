/** 将 Nitro 的 HTTP 与 WebSocket 请求转交给同一个 Convex 引擎。 */
import type { SyncConnection } from "@vultro/core";
import { defineWebSocketHandler } from "nitro";
import { backendRuntime } from "./nitro-runtime.ts";
import { handleRuntimeHttp, isLocalDevRequest } from "./server-runtime-common.ts";

const connections = new WeakMap<object, SyncConnection>();

export default defineWebSocketHandler(
  {
    upgrade(request) {
      if (!backendRuntime().syncPathPattern.test(new URL(request.url).pathname)) {
        return new Response(null, { status: 404 });
      }
    },
    open(peer) {
      const local =
        import.meta.dev === true && isLocalDevRequest(peer.request, peer.remoteAddress);
      connections.set(peer, backendRuntime().sync.attach(peer, { local }));
    },
    message(peer, message) {
      const connection = connections.get(peer);
      if (connection) return backendRuntime().sync.receive(connection, message.text());
    },
    close(peer) {
      const connection = connections.get(peer);
      if (connection) backendRuntime().sync.detach(connection);
      connections.delete(peer);
    },
  },
  (event) =>
    handleRuntimeHttp(
      backendRuntime(),
      event.req,
      import.meta.dev === true &&
        isLocalDevRequest(
          event.req,
          event.req.headers.get("x-vultro-client-ip") ?? undefined,
        ),
    ),
);
