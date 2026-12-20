/** 注册 Bun SQLite 上的 Convex 运行时及协议路由。 */
import { mkdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathPrefix } from "@vultro/core";
import type { NitroModule } from "nitro/types";
import { renderConvexRegistry } from "./registry";
import { devDashboardOrigin } from "./runtime/dev-access";

/** 模块选项。prefix 是挂载全部 Convex 协议路由的路径，省略时挂载在站点根路径。 */
export interface vultroNitroOptions {
  prefix?: string;
}

/** 创建 Nitro 模块，统一配置 HTTP、WebSocket 和开发面板使用的 Convex 路径。 */
export function vultroNitro({ prefix }: vultroNitroOptions = {}): NitroModule {
  const pathPrefix = normalizePathPrefix(prefix);
  return {
    name: "vultro-convex",
    setup(nitro) {
      const { options } = nitro;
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
      // 依赖 Convex 的应用启动插件需在引擎初始化完成后运行。
      options.plugins.unshift(runtimeFile("plugin"));
      options.handlers.push({
        route: pathPrefix + "/api/:version/sync",
        handler: runtimeFile("sync"),
        ws: true,
      });
      // HTTP actions 在协议前缀下继续通过 /_http 区分，避免接管页面路由。
      const http = runtimeFile("http");
      for (const route of [
        "/api/**",
        "/_http/**",
        "/_storage/**",
        "/health",
        "/.well-known/jwks.json",
      ]) {
        options.handlers.push({ route: pathPrefix + route, handler: http });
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
    watcher.close();
  });
  nitro.hooks.hook("close", () => watcher.close());
}
