/** 注册 Convex 运行时及协议路由，并按 Nitro preset 选择 Node、Bun 或 Cloudflare Worker 实现。 */
import { mkdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathPrefix } from "@vultro/core";
import type { NitroModule } from "nitro/types";
import { readAgentStatus, writeAgentStatus } from "./agent-status";
import { renderConvexRegistry } from "./registry";
import {
  registerCloudflareBackend,
  type CloudflareRuntimeOptions,
} from "@vultro/cli/nitro-shared/cloudflare";
import { devDashboardOrigin } from "@vultro/cli/nitro-shared/dev-access";

export type { CloudflareRuntimeOptions as vultroNitroCloudflareOptions };

/** 模块选项。prefix 是挂载全部 Convex 协议路由的路径，省略时挂载在站点根路径。 */
export interface vultroNitroOptions {
  prefix?: string;
  /** Cloudflare Worker 预设下的 DO / R2 配置覆盖。 */
  cloudflare?: CloudflareRuntimeOptions;
}

/** 判断 Nitro preset 是否属于 Cloudflare Worker 运行时（排除纯静态 Pages 预设）。 */
export function isCloudflareWorkerPreset(preset: string | undefined): boolean {
  const normalized = (preset ?? "").toLowerCase().replace(/_/g, "-");
  return normalized.startsWith("cloudflare") && !normalized.endsWith("-static");
}

/** 创建 Nitro 模块，统一配置 HTTP、WebSocket 和开发面板使用的 Convex 路径。 */
export function vultroNitro({
  prefix,
  cloudflare: cloudflareOptions,
}: vultroNitroOptions = {}): NitroModule {
  const pathPrefix = normalizePathPrefix(prefix);
  return {
    name: "vultro-convex",
    setup(nitro) {
      const { options } = nitro;
      const cloudflare = isCloudflareWorkerPreset(options.preset);

      // 把 Nitro 的挂载前缀注入 Vite 客户端环境，前端用 import.meta.env.VITE_CONVEX_URL
      // 读取，不在应用代码里硬编码 /convex。外部显式设置的地址优先保留。
      if (!process.env.VITE_CONVEX_URL) {
        process.env.VITE_CONVEX_URL = pathPrefix || "/";
      }
      if (options.dev) printDevDashboard(nitro, pathPrefix);
      const runtimeFile = (path: string) =>
        fileURLToPath(new URL(`./runtime/${path}.ts`, import.meta.url));
      options.features.websocket = true;
      options.virtual["#vultro/convex-registry"] = () =>
        renderConvexRegistry(options.rootDir, pathPrefix);

      if (cloudflare) {
        registerCloudflareBackend(nitro, pathPrefix, cloudflareOptions);
      } else {
        // 开发服务跟随 Vite 进程，生产产物按 Nitro preset 选择 SQLite。
        const bun = options.dev
          ? Boolean(process.versions.bun)
          : options.preset === "bun";
        options.alias["#vultro/sqlite"] = fileURLToPath(
          import.meta.resolve(
            bun ? "@vultro/cli/sqlite-bun" : "@vultro/cli/sqlite-node",
          ),
        );
        options.plugins.unshift(runtimeFile("plugin"));
        options.handlers.push({
          route: pathPrefix + "/api/:version/sync",
          handler: runtimeFile("sync"),
          ws: true,
        });
        for (const route of [
          "/api/**",
          "/_http/**",
          "/_storage/**",
          "/health",
          "/.well-known/jwks.json",
        ]) {
          options.handlers.push({
            route: pathPrefix + route,
            handler: runtimeFile("http"),
          });
        }
      }
      // 开发环境在 HTML 页面 </head> 前插入托管 DevTools 单文件脚本。
      if (options.dev) {
        options.handlers.push({
          route: "/**",
          middleware: true,
          handler: runtimeFile("devtools"),
        });
      }
    },
  };
}

/** 默认模块支持 Nitro 配置中的字符串写法。 */
export default vultroNitro();

/** Nitro 写入实际监听地址后，输出 Dashboard 链接。 */
function printDevDashboard(
  nitro: Parameters<NitroModule["setup"]>[0],
  prefix: string,
) {
  // Nitro 原生开发服务器和 Vite 集成都在监听就绪后原子写入此文件。
  const directory = join(nitro.options.rootDir, "node_modules", ".nitro");
  const filename = "nitro.dev.json";
  const startedAt = new Date().toISOString();
  const runtime =
    typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"
      ? "bun"
      : "node";
  let readyWritten = false;
  mkdirSync(directory, { recursive: true });
  const watcher = watch(directory, { persistent: false }, (_event, changed) => {
    if (changed !== filename) return;
    let dev: { pid?: number; url?: string } | undefined;
    try {
      dev = JSON.parse(readFileSync(join(directory, filename), "utf8")).dev;
    } catch {
      return;
    }
    // 另一个开发进程可能共用目录，避免把当前令牌关联到它的地址。
    if (dev?.pid !== process.pid || !dev.url) return;
    let deployment: URL;
    try {
      deployment = new URL(process.env.CONVEX_URL || dev.url);
    } catch {
      nitro.logger.warn("CONVEX_URL 无法解析，未输出 Dashboard 链接");
      watcher.close();
      return;
    }
    if (deployment.hostname === "0.0.0.0") deployment.hostname = "127.0.0.1";
    if (deployment.hostname === "[::]") deployment.hostname = "[::1]";
    deployment.pathname = deployment.pathname.replace(/\/+$/, "") + prefix;
    const dashboard = new URL(devDashboardOrigin);
    dashboard.searchParams.set("deploymentUrl", deployment.href);
    // 兼容仍要求参数非空的托管页面；未配置 token 时，local 只是协议占位值。
    dashboard.searchParams.set(
      "adminKey",
      process.env.CONVEX_ADMIN_TOKEN || "local",
    );
    nitro.logger.info("Dashboard  " + dashboard.href);
    // 同步写 .vultro/agent/status.json，供 vultro mcp 自动发现本次 dev 后端。
    const backendUrl = deployment.href.replace(/\/+$/, "");
    writeAgentStatus(nitro.options.rootDir, {
      pid: process.pid,
      startedAt,
      runtime,
      backendUrl,
      ready: true,
      stopped: false,
    });
    readyWritten = true;
    watcher.close();
  });
  const markStopped = () => {
    // 只更新本次进程写的状态，避免覆盖另一个正在运行的 dev server。
    if (!readyWritten) return;
    const current = readAgentStatus(nitro.options.rootDir);
    if (current?.pid === process.pid) {
      writeAgentStatus(nitro.options.rootDir, { ready: false, stopped: true });
    }
  };
  // SIGINT / SIGTERM / 正常退出都先把状态标成 stopped，MCP 不会误连已退出进程。
  process.once("exit", markStopped);
  process.once("SIGINT", markStopped);
  process.once("SIGTERM", markStopped);
  nitro.hooks.hook("close", () => {
    watcher.close();
    markStopped();
    process.off("exit", markStopped);
    process.off("SIGINT", markStopped);
    process.off("SIGTERM", markStopped);
  });
}
