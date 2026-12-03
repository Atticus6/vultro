/**
 * ============================================================================
 * Bun handler
 * ============================================================================
 *
 * 生成一个可直接交给 `Bun.serve()` 的 handler 对象：
 *
 * ```ts
 * const handler = createBunHandler(runtime);
 * Bun.serve({ port: 3000, routes: { "/*": index }, ...handler });
 * ```
 *
 * 为什么返回 handler 而不是自己调用 `Bun.serve`：
 *
 * - **路由编排属于应用层**。应用要决定前端页面怎么挂（HTML 导入、静态目录、
 *   还是完全不要页面）、要不要加自己的路由，这些不该被库锁死；
 * - handler 是纯对象（`{ fetch, websocket }`），可以直接展开到任意
 *   `Bun.serve` 配置里，也可以被测试单独调用；
 * - 前端页面由应用以 `routes: { "/*": htmlBundle }` 挂载——`Bun.HTMLBundle`
 *   只能作为 route 值使用，塞进 `new Response()` 只会得到
 *   `"[object HTMLBundle]"`，所以这一步必须由调用方在 `Bun.serve` 里完成。
 *
 * 关于路由优先级（已实测）：`routes` 里更具体的模式优先于通配符，所以
 * 应用如果同时注册 `/api/*` 和 `/*`，API 不会被 SPA 回退吞掉。
 *
 * 关于 WebSocket 生命周期：Bun 的 `server.upgrade()` 只负责握手，真正的
 * `ServerWebSocket` 要等 `websocket.open(ws)` 才拿到。所以 `attach` 必须在
 * `open` 里做——`fetch` 阶段只有 `request`，没有可发送的连接对象。
 */

import type { BunRuntime } from "./runtime.ts";
import { attachBunSocket, isLocalHost, syncSocketDataToString } from "./runtime.ts";

/**
 * WebSocket 连接上挂的会话数据。
 *
 * `Bun.serve` 的 `server.upgrade(request, { data })` 会把它带到
 * `websocket.open(ws)` 的 `ws.data` 上。
 */
export interface BunSocketData {
  /**
   * 这次连接是否来自本机（受信）。
   *
   * 用 `server.requestIP()` 的真实远端地址判定，**不是** hostname——
   * hostname 来自 Host 头，客户端可以伪造。
   */
  local: boolean;
  /** `open` 之后由 `SyncEngine` 创建的连接状态。 */
  connection?: ReturnType<typeof attachBunSocket>;
}

/**
 * `Bun.serve` 传给 fetch / route handler 的 server 句柄中我们用到的那部分。
 *
 * 只声明 `upgrade`：WebSocket 握手需要它，其余能力本封装不依赖，
 * 保持最小接口可以避免绑定 Bun 的具体版本类型。
 */
interface BunServerHandle {
  upgrade(request: Request, options?: { data: BunSocketData }): boolean;
  /** 真实远端地址；用于判断连接是否来自本机。 */
  requestIP?(request: Request): { address: string } | null;
}

/**
 * 可直接展开进 `Bun.serve({ ...handler })` 的 handler。
 *
 * 用 `Bun.ServerWebSocket` 而不是自定义结构：`Bun.serve` 对 `websocket`
 * 字段做严格类型匹配，自定义的「最小结构」会因缺少 `data` 之外的方法
 * 而无法赋值。
 */
export interface BunHandler {
  fetch(request: Request, server: BunServerHandle): Promise<Response | undefined>;
  websocket: {
    open(ws: Bun.ServerWebSocket<BunSocketData>): void;
    message(ws: Bun.ServerWebSocket<BunSocketData>, message: string | Buffer): void;
    close(ws: Bun.ServerWebSocket<BunSocketData>): void;
  };
}

/** `createBunHandler` 的选项。 */
export interface BunHandlerOptions {
  /**
   * 覆盖 runtime 的路由前缀。
   *
   * **通常不需要传**：`createBunRuntime({ prefix })` 已经处理好了
   * handler 剥离前缀和 `deploymentUrl` 拼接。这里只用于测试或特殊场景。
   */
  prefix?: string;
  /**
   * 传输方式；默认 `"tcp"`。
   *
   * `Bun.serve({ unix })` 的 `server.requestIP()` 会返回 `null`，此时无法用
   * socket 地址判断来源。Unix socket 只能被本机进程访问（例如 Vite dev
   * proxy），所以显式传 `"unix"` 时把「拿不到 peer 地址」视为本机连接。
   */
  transport?: "tcp" | "unix";
}

/**
 * 创建一个 Bun handler。
 *
 * 处理三类请求：
 * 1. `WS /api/<version>/sync`：升级为 WebSocket，交给 `SyncEngine`；
 * 2. `/api/*`、`/_storage/*`、`/health` 等：交给 Convex HTTP API；
 * 3. 其余：返回 404（页面由调用方的 `routes` 处理）。
 */
export function createBunHandler(
  runtime: BunRuntime,
  options: BunHandlerOptions = {},
): BunHandler {
  // 本机免 token 是否开启由 runtime 决定（见 `BunRuntimeOptions.trustLocalhost`），
  // 这样应用只需要配置一处。
  const { trustLocalhost } = runtime;
  // 默认用 runtime 已规范化的前缀；显式传 options.prefix 时才覆盖。
  const routePrefix = options.prefix ? normalizePrefix(options.prefix) : runtime.prefix;
  const fetchHandler = async (
    request: Request,
    server: BunServerHandle,
  ): Promise<Response | undefined> => {
    // 「是否来自本机」必须在**任何 Request 重建之前**算出来。
    //
    // Bun 的 `server.requestIP()` 只认得它自己创建的那个 Request 对象；
    // 一旦用 `new Request(url, request)` 克隆，再传进 requestIP 会返回
    // `null`（已实测）。而下面的双斜杠规范化正好会重建 Request，若在那之后
    // 判定，本机请求会被误判成外部请求，dashboard 直接 403。
    const local = trustLocalhost && isLocalPeer(server, request, options.transport);

    // 记录原始请求：WebSocket 升级必须用它，不能用重建后的。
    //
    // `server.upgrade()` 只认 Bun 自己创建的那个 Request 对象；传
    // `new Request(url, request)` 重建出来的对象会让握手直接失败
    // （已实测：原始请求成功、重建后 ERROR）。
    const originalRequest = request;

    // 剥离路由前缀：只改进入 handler 时的路径，交给内核的是原始路径。
    //
    // 这一步必须在 `requestIP()` 之后做——它会重建 Request，而
    // `requestIP()` 只认 Bun 自己创建的那个对象（见上面的注释）。
    if (routePrefix) {
      const stripped = stripPrefix(request, routePrefix);
      if (!stripped) {
        // 不在前缀下：handler 只管前缀内的路径，其余交给调用方的 `routes`
        // 或 404。这里不能返回 `undefined`——Bun 会报
        // "Expected a Response object"（已实测）。
        return new Response("Not found", { status: 404 });
      }
      request = stripped;
    }

    // 折叠重复的起始斜杠。
    //
    // 官方 dashboard 用字符串拼接请求地址（`deploymentUrl + "/api/shapes2"`），
    // 用户填带尾斜杠的 deployment URL 时会得到 `//api/...`。不规范化的话
    // 下面的 `startsWith("/api/")` 不会命中。
    {
      const probe = new URL(request.url);
      if (probe.pathname.startsWith("//")) {
        probe.pathname = probe.pathname.replace(/^\/{2,}/, "/");
        request = new Request(probe, request);
      }
    }
    const url = new URL(request.url);

    // WebSocket 同步：Convex 客户端固定连接 /api/<version>/sync。
    if (url.pathname === "/sync" || url.pathname.endsWith("/sync")) {
      // 用原始请求升级（重建过的 Request 会让握手失败），路径判断已经
      // 用剥离前缀后的 `url.pathname` 完成。
      const upgraded = server.upgrade(originalRequest, { data: { local } });
      return upgraded
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (isApiPath(url.pathname)) {
      // `local` 用真实远端地址判定（`server.requestIP`），不是 Host 头。
      // 这决定了能否调用 `_system/frontend/*` 等受信接口。
      return runtime.handle(request, { local });
    }

    return new Response("Not found", { status: 404 });
  };

  return {
    fetch: fetchHandler,
    websocket: {
      open(ws) {
        // 到这里才拿到可发送的 ServerWebSocket，交给同步引擎。
        ws.data.connection = attachBunSocket(
          runtime.sync,
          {
            send: (data: string) => ws.send(data),
            close: (code?: number, reason?: string) => ws.close(code, reason),
          },
          { local: ws.data.local },
        );
      },
      message(ws, message) {
        const connection = ws.data.connection;
        if (!connection) return;
        void runtime.sync.receive(connection, syncSocketDataToString(message));
      },
      close(ws) {
        const connection = ws.data.connection;
        if (connection) runtime.sync.detach(connection);
      },
    },
  };
}

/**
 * 判断连接是否来自本机。
 *
 * 用 `server.requestIP()` 拿真实远端地址，**不能**用 hostname：hostname
 * 来自请求的 Host 头，客户端伪造 `Host: localhost` 就能绕过鉴权。
 *
 * **反向代理**：同机 nginx / Caddy 转发后 socket 地址一律是 `127.0.0.1`，
 * 公网请求会被误判为本机。所以只要请求带转发头，就**不**认本机——
 * 真实来源只有代理知道，而 `X-Forwarded-For` 本身又可被客户端伪造，
 * 与其猜，不如直接不信任。这类部署应当配 `adminToken`。
 *
 * 拿不到远端地址时同样按「不受信」处理（安全默认）。
 */
export function isLocalPeer(
  server: Pick<BunServerHandle, "requestIP">,
  request: Request,
  transport: "tcp" | "unix" = "tcp",
): boolean {
  const peer = server.requestIP?.(request);
  // Unix socket 拿不到 peer；它只被本机进程（dev 的 Vite 代理）连接，
  // 不对外网暴露，按本机处理。转发头否决只对 TCP 生效——「前面有反向
  // 代理」的威胁模型只存在于 TCP（nginx 转发的 socket 地址是 127.0.0.1），
  // unix socket 的连接来源本身就是受信的本机代理。
  if (!peer) return transport === "unix";
  // 有转发头说明前面有代理，socket 地址不再代表真实来源。
  if (hasForwardingHeaders(request)) return false;
  if (!peer.address) return false;
  // IPv4-mapped IPv6（`::ffff:127.0.0.1`）也要认。
  const address = peer.address.replace(/^::ffff:/, "");
  return isLocalHost(address);
}

/**
 * 请求是否经过反向代理（带任一标准转发头）。
 *
 * 只用来**否定**本机判定，不用来推导真实来源——这些头客户端也能伪造。
 */
function hasForwardingHeaders(request: Request): boolean {
  return (
    request.headers.has("x-forwarded-for") ||
    request.headers.has("x-real-ip") ||
    request.headers.has("forwarded")
  );
}

/**
 * 把前缀规范成 `/xxx` 形式。
 *
 * 接受 `"v"` / `"/v"` / `"/v/"` 三种写法，统一成 `/v`；空串原样返回。
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * 从请求路径里剥掉前缀，返回新路径的 Request。
 *
 * 前缀不匹配时返回 `null`。只改 pathname，保留 method / headers / body，
 * 内核看到的与直接访问原始路径完全一致。
 */
function stripPrefix(request: Request, prefix: string): Request | null {
  const url = new URL(request.url);
  // 精确匹配 `/v`，或 `/v/` 开头（避免 `/version` 被误判成 `/v` 下的路径）。
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  url.pathname = url.pathname.slice(prefix.length) || "/";
  return new Request(url, request);
}

/** 与 Cloudflare 版 `worker.ts` 一致的 API 路由前缀。 */
function isApiPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_storage/") ||
    pathname.startsWith("/_http/") ||
    pathname === "/_http" ||
    pathname === "/_dashboard" ||
    pathname.startsWith("/_dashboard/") ||
    pathname === "/health"
  );
}
