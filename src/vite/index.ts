/// <reference path="./config.d.ts" />
/** Vultro Vite 插件：扫描 convex/ 项目并生成虚拟函数注册表，不依赖 Nitro。 */
import { fileURLToPath } from "node:url";
import { dirname, join, sep } from "node:path";
import type { Plugin } from "vite";

import {
  createDevToolsHooks,
  resolveDevToolsOptions,
  START_BOOTSTRAP_ID,
} from "../devtools/vite.ts";
import type { VultroDevToolsOptions } from "../devtools/vite.ts";
import { parsePrefix } from "../routing.ts";
import { printEmbeddedDashboard } from "./dashboard.ts";
import { renderConvexRegistry } from "./registry.ts";

const ROUTING_ID = "virtual:vultro/internal-routing";
const CONFIG_ID = "virtual:vultro/config";
const RESOLVED_CONFIG_ID = "\0" + CONFIG_ID;
const REGISTRY_ID = "virtual:vultro-convex-registry";
const RESOLVED_REGISTRY_ID = "\0" + REGISTRY_ID;
const MODULE_PREFIX = "virtual:vultro-convex-module?path=";

/** 规范化挂载前缀，保证以 / 开头、不以 / 结尾；根路径返回空字符串。 */
export function normalizePathPrefix(prefix: string): string {
  const trimmed = prefix.trim().replaceAll(/^\/+|\/+$/g, "");
  return trimmed ? "/" + trimmed : "";
}

/** 把源文件路径包装成虚拟模块说明符，由插件解析回真实文件。 */
function moduleSpecifier(filePath: string): string {
  return MODULE_PREFIX + encodeURIComponent(filePath);
}

/** 插件配置项。 */
interface VultroViteBaseOptions<Prefix extends string> {
  /** Convex 协议挂载前缀，默认 /convex。 */
  prefix?: Prefix;
  /** 是否在开发时注入 DevTools，默认 true；可传入位置、语言，或用 false 关闭。 */
  devtools?: boolean | VultroDevToolsOptions;
}

/** 带路径参数时必须提供命名空间；动态字符串仍由运行时验证。 */
export type VultroViteOptions<Prefix extends string = string> =
  VultroViteBaseOptions<Prefix> &
    ([Extract<NoInfer<Prefix>, `${string}/:${string}` | `:${string}`>] extends [
      never,
    ]
      ? { namespace?: string }
      : { namespace: string });

/**
 * 创建 Vultro Vite 插件。
 *
 * 插件负责：
 * - 生成虚拟函数注册表，供 Cloudflare Worker / Durable Object 运行时导入；
 * - 在未显式设置时注入默认 VITE_CONVEX_URL；
 * - 监听 convex/ 新增或删除函数文件并刷新注册表。
 */
export function vultro(): Plugin;
export function vultro<const Prefix extends string>(
  options: VultroViteOptions<Prefix>,
): Plugin;
export function vultro(options: VultroViteOptions = {}): Plugin {
  const prefix = normalizePathPrefix(options.prefix ?? "/convex");
  const params = parsePrefix(prefix);
  const namespace = options.namespace;
  if (
    (namespace !== undefined &&
      (typeof namespace !== "string" || !namespace.trim())) ||
    (params.length > 0 && !namespace)
  ) {
    throw new Error(
      "Vultro requires a non-empty namespace when prefix has path parameters",
    );
  }
  const devtoolsOptions = resolveDevToolsOptions(options.devtools);
  const devtools = devtoolsOptions && createDevToolsHooks(devtoolsOptions);
  let root = process.cwd();
  let convexUrl = prefix || "/";
  let development = false;
  return {
    name: "vultro",
    config(config, { command, mode }) {
      if (command !== "serve" || mode !== "development") return;
      const cors = config.server?.cors;
      if (cors === false) return;
      // Vite 默认会截获 OPTIONS；继续交给 Worker，由它返回 Convex 的 CORS 和本地网络许可。
      return { server: { cors: { preflightContinue: true } } };
    },
    configResolved(config) {
      root = config.root;
      development = config.command === "serve" && config.mode === "development";
      devtools && devtools.configResolved(config);
      // 旧客户端仍可读取 VITE_CONVEX_URL；虚拟模块使用同一个最终地址。
      const configuredUrl = config.env.VITE_CONVEX_URL;
      if (typeof configuredUrl === "string" && configuredUrl) {
        const overrideParams = parsePrefix(
          new URL(configuredUrl, "http://localhost").pathname,
        );
        if (
          params.some((name) => !overrideParams.includes(name)) ||
          overrideParams.some((name) => !params.includes(name))
        ) {
          throw new Error(
            "VITE_CONVEX_URL must include the same path parameters as the Vultro prefix",
          );
        }
        convexUrl = configuredUrl;
      } else {
        convexUrl = prefix || "/";
        config.env.VITE_CONVEX_URL = convexUrl;
      }
    },
    transformIndexHtml() {
      return devtools ? devtools.transformIndexHtml() : [];
    },
    transform(code, id) {
      if (this.environment.config.consumer === "client" && devtools) {
        return devtools.transformStartClient(code, id);
      }
    },
    resolveId(id) {
      if (development && devtools && id === START_BOOTSTRAP_ID)
        return "\0" + id;
      if (id === ROUTING_ID) {
        // 发布包使用 JS，工作区直接运行时使用 TS。
        const path = fileURLToPath(import.meta.url);
        const extension = path.endsWith(".ts") ? "ts" : "js";
        return join(dirname(path), "..", `routing.${extension}`);
      }
      if (id === CONFIG_ID) return RESOLVED_CONFIG_ID;
      if (id === REGISTRY_ID) return RESOLVED_REGISTRY_ID;
      if (id.startsWith(MODULE_PREFIX)) {
        return decodeURIComponent(id.slice(MODULE_PREFIX.length));
      }
    },
    async load(id) {
      if (id === RESOLVED_CONFIG_ID) {
        return `import { fillPrefix } from ${JSON.stringify(ROUTING_ID)};
export const prefix = ${JSON.stringify(prefix)};
export const convexUrl = ${JSON.stringify(convexUrl)};
export const namespace = ${JSON.stringify(namespace)};
export const getConvexUrl = (params = {}) => fillPrefix(convexUrl, params, ${JSON.stringify(params)});`;
      }
      if (id !== RESOLVED_REGISTRY_ID) {
        return devtools ? devtools.loadStartBootstrap(id) : undefined;
      }
      return await renderConvexRegistry(
        root,
        prefix,
        moduleSpecifier,
        namespace,
      );
    },
    configureServer(server) {
      devtools && devtools.configureServer(server);
      if (development && params.length === 0)
        printEmbeddedDashboard(server, prefix);
      const convexDir = join(root, "convex") + sep;
      const refresh = (file: string) => {
        if (!file.startsWith(convexDir)) return;
        for (const environment of Object.values(server.environments)) {
          const module =
            environment.moduleGraph.getModuleById(RESOLVED_REGISTRY_ID);
          if (module) environment.moduleGraph.invalidateModule(module);
        }
        server.ws.send({ type: "full-reload" });
      };
      server.watcher.on("add", refresh);
      server.watcher.on("unlink", refresh);
    },
  };
}

export default vultro;
