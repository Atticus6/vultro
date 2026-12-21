/** 将 Convex HTTP API、文件请求及 HTTP actions 交给 Core。 */
import { defineHandler } from "nitro";
import { getRequestIP } from "nitro/h3";
import { isLocalDevRequest } from "@vultro/cli/nitro-shared/dev-access";
import { useConvexRuntime } from "@vultro/cli/nitro-shared/state";

export default defineHandler((event) =>
  useConvexRuntime().http(event.req, {
    local: isLocalDevRequest(event.req, getRequestIP(event)),
  }),
);
