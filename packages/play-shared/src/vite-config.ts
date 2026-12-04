import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { vultroCodegen, wasmModulePlugin } from "@vultro/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * play 三个运行时 app 共用的 Vite 配置工厂。
 *
 * Vite 同时构建两个环境：
 * - 浏览器端：index.html -> src/main.tsx -> 共享的 `src/client.tsx`；
 * - 服务端：由 `@vultro/vite-plugin` 在编译期注入虚拟入口。
 *
 * `@cloudflare/vite-plugin` 只在 runtime 为 cloudflare 时生效；Bun / Node
 * 由插件在 `config` 钩子里禁用。应用只需要在 `vite.config.ts` 里调用
 * `createPlayViteConfig({ port })`。
 */

/**
 * 允许跨域访问 Convex HTTP API 的本地开发 origin。
 *
 * 除了本地页面之外，还放行 Convex 官方的 embedded page，方便在同一个宿主
 * 页面里对比两个 Dashboard 的嵌入协议。非 localhost 部署仍然由
 * `@vultro/core` 的 `VULTRO_ADMIN_TOKEN` 控制，不会因为这份开发配置而暴露数据。
 */
const DASHBOARD_DEV_ORIGINS = new Set([
  "http://localhost:5174",
  "http://127.0.0.1:5174",
  "http://127.0.0.1:5175",
  // `apps/dashboard-self-hosted` 的 Vite dev server（见该应用的 vite.config.ts）。
  "http://localhost:6790",
  "http://127.0.0.1:6790",
  // 本地用官方 dashboard-self-hosted 做对比（NEXT_PUBLIC_SKIP_LOGIN）
  "http://localhost:6791",
  "http://127.0.0.1:6791",
  "http://localhost:6792",
  "http://127.0.0.1:6792",
  "https://dashboard-embedded.convex.dev",
]);

/** 只有 Convex HTTP API 需要这份开发期 CORS。 */
function needsDashboardCors(pathname: string): boolean {
  return pathname.startsWith("/api/");
}

/**
 * 把重复的起始斜杠折叠成单个。
 *
 * 官方 dashboard 用字符串拼接请求地址（`deploymentUrl + "/api/shapes2"`），
 * 用户在登录框里填 `http://localhost:5173/`（带尾斜杠）时就会得到
 * `http://localhost:5173//api/shapes2`。Vite 会把这种路径 307 重定向到
 * `/api/shapes2`，而浏览器对重定向响应不做预检，最终报
 * “No 'Access-Control-Allow-Origin' header”。这里先规范化再匹配。
 */
function normalizePathname(pathname: string): string {
  return pathname.replace(/^\/{2,}/, "/");
}

/**
 * 开发期 CORS / 预检中间件。
 *
 * 生产环境由 Hono 的 `cors()` 中间件处理；但 Vite dev server 会自己拦截
 * OPTIONS 预检，导致：
 * - 自定义头 `x-vultro-admin-key` 的预检失败；
 * - 公网 origin（Convex 官方 embedded page）访问 localhost 时被 Chrome 的
 *   Private Network Access 拒绝。
 *
 * 这个中间件只在 dev 生效，显式实现与 Worker 一致的预检响应，并补上
 * `Access-Control-Allow-Private-Network`，让本地也能用官方页面做对比测试。
 */
function dashboardDevCors(): Plugin {
  return {
    name: "vultro-dashboard-dev-cors",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const rawPathname = (request.url ?? "/").split("?")[0] ?? "/";
        // 双斜杠路径（`//api/...`）先规范化，否则会被 Vite 307 重定向，
        // 导致预检拿不到 CORS 头。改写 request.url 让后续 handler 也走单斜杠。
        const pathname = normalizePathname(rawPathname);
        if (pathname !== rawPathname) {
          const query = (request.url ?? "").slice(rawPathname.length);
          request.url = pathname + query;
        }
        if (!needsDashboardCors(pathname)) {
          next();
          return;
        }

        const originHeader = request.headers.origin;
        const origin = typeof originHeader === "string" ? originHeader : "";
        let normalized = "";
        try {
          normalized = origin ? new URL(origin).origin : "";
        } catch {
          normalized = "";
        }
        // 只允许显式列出的公网 / 本地 origin；用规范化后的 origin 比较，
        // 避免 `https://evil.example.com.dashboard-embedded.convex.dev` 之类的前缀欺骗。
        if (!normalized || !DASHBOARD_DEV_ORIGINS.has(normalized)) {
          if (request.method === "OPTIONS") {
            response.statusCode = 403;
            response.end();
            return;
          }
          next();
          return;
        }

        // 非预检请求也要补 CORS 头；@vultro/core 的 dashboard 允许列表
        // 默认只含 5174，本地官方 dashboard 6792 需要这份 dev 兼容头。
        response.setHeader("access-control-allow-origin", origin);
        response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
        response.setHeader(
          "access-control-allow-headers",
          "authorization, content-type, x-vultro-admin-key, convex-client",
        );
        response.setHeader("access-control-expose-headers", "content-type");
        response.setHeader("access-control-max-age", "600");
        response.setHeader("vary", "Origin");
        if (request.headers["access-control-request-private-network"] === "true") {
          response.setHeader("access-control-allow-private-network", "true");
        }
        if (request.method === "OPTIONS") {
          response.statusCode = 204;
          response.end();
          return;
        }
        next();
      });
    },
  };
}

/** `createPlayViteConfig` 的选项。 */
export interface PlayViteConfigOptions {
  /** 当前应用的 Vite dev server 端口；三个运行时各用一个端口，避免测试互相复用。 */
  port: number;
  /**
   * 当前 app 使用的运行时。
   *
   * 用于决定是否启用 WASM 内嵌插件：Bun / Node 无法直接 import `.wasm`，
   * 需要 `wasmModulePlugin()` 转成 `WebAssembly.Module`；Cloudflare 的
   * workerd 反而禁止 `new WebAssembly.Module(bytes)`（Wasm code generation
   * disallowed by embedder），必须保留 wrangler 原生的 `.wasm` 导入。
   */
  runtime: "cloudflare" | "bun" | "node";
  /**
   * Cloudflare 本地持久化目录（相对 app 根目录），默认 `.vultro/state`。
   *
   * Miniflare 会在该目录下再追加版本号 `v3`，所以默认落到
   * `.vultro/state/v3`。统一成 `.vultro` 后，`vultro dev` 在 Cloudflare /
   * Bun / Node 三个运行时下都把数据放在同一个目录：
   *
   * - Cloudflare：`.vultro/state/v3/{do,d1,r2,...}`（Miniflare 模拟状态）
   * - Bun / Node：`.vultro/data.sqlite` + `.vultro/blobs`
   *
   * 清理、备份、gitignore 规则因此只需要一套。
   */
  cloudflarePersistDir?: string;
}

/**
 * 三个 play 运行时 app 共用的 Vite 配置。
 *
 * 配置本身只关心「前端 + Vultro 插件」；具体跑哪个运行时由各自的
 * `vultro.config.ts` 决定。`vultroCodegen` 会在 `cloudflare()` 之前读取
 * 配置，并在 runtime 不是 cloudflare 时禁用 Cloudflare 插件。
 */
export function createPlayViteConfig(options: PlayViteConfigOptions) {
  return defineConfig({
    plugins: [
      // 监听共享的 convex/，文件变化后自动重跑 vultro codegen。
      vultroCodegen(),
      // Convex Auth 的密码组件依赖 `password-hash-wasm`；Bun / Node 的 dev
      // SSR 必须经过这里把 `.wasm` 变成可实例化的 `WebAssembly.Module`。
      // Cloudflare 反而要保留原生 `.wasm` 导入（workerd 禁止动态编译）。
      ...(options.runtime === "cloudflare" ? [] : [wasmModulePlugin()]),
      dashboardDevCors(),
      react(),
      tailwindcss(),
      // 不需要手动 import vultro.config.ts：vultroCodegen 会读取它，并把
      // wrangler 配置（含 run_worker_first）注入给 cloudflare 插件。
      //
      // `persistState.path` 让 Cloudflare 的本地模拟状态也落在 `.vultro/`，
      // 与 Bun / Node 的数据目录一致；默认值仍是 wrangler 的 `.wrangler/state`。
      cloudflare({
        persistState: {
          // Miniflare 会在此目录后再拼 `v3`，因此这里写 `.vultro/state`。
          path: options.cloudflarePersistDir ?? ".vultro/state",
        },
      }),
    ],
    server: {
      port: options.port,
      // 由上面的中间件接管 dashboard API 的预检；关闭 Vite 自带 CORS，
      // 避免它用一套不同的 header 规则覆盖 Worker 的白名单语义。
      cors: false,
    },
  });
}
