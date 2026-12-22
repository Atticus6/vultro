/** 注册 Convex 运行时及协议路由，并按 Nitro preset 选择 Node、Bun 或 Cloudflare Worker 实现。 */
import { mkdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathPrefix } from "@vultro/core";
import type { NitroModule } from "nitro/types";
import { writeAgentStatus, writeAgentStatusIfOwner } from "./agent-status";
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
  /** 开发环境是否向 HTML 注入托管 DevTools 外部脚本；默认 true，设为 false 可关闭。 */
  devtools?: boolean;
}

/** 规范化 Nitro preset 名称，便于比较不同分隔符写法。 */
function normalizeNitroPreset(preset: string | undefined): string {
  return (preset ?? "").toLowerCase().replace(/_/g, "-");
}

/** 规范化 Nitro baseURL 为无尾斜杠的路径前缀；根路径返回空字符串。 */
function normalizeBasePath(baseURL: string | undefined): string {
  const trimmed = (baseURL ?? "").trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/** 判断 Nitro preset 是否属于 Cloudflare Worker 运行时（排除 Pages 与纯静态预设）。 */
export function isCloudflareWorkerPreset(preset: string | undefined): boolean {
  const normalized = normalizeNitroPreset(preset);
  return (
    normalized.startsWith("cloudflare") &&
    !normalized.startsWith("cloudflare-pages") &&
    !normalized.endsWith("-static")
  );
}

/** cloudflare-pages 产物不能自行导出 Durable Object，后端配置无法可靠工作。 */
function isCloudflarePagesPreset(preset: string | undefined): boolean {
  return normalizeNitroPreset(preset).startsWith("cloudflare-pages");
}

/** 创建 Nitro 模块，统一配置 HTTP、WebSocket 和开发面板使用的 Convex 路径。 */
export function vultroNitro({
  prefix,
  cloudflare: cloudflareOptions,
  devtools = true,
}: vultroNitroOptions = {}): NitroModule {
  const pathPrefix = normalizePathPrefix(prefix);
  return {
    name: "vultro-convex",
    setup(nitro) {
      const { options } = nitro;
      if (isCloudflarePagesPreset(options.preset)) {
        throw new Error(
          "Vultro Convex 后端依赖 Durable Object，不支持 cloudflare-pages preset；请改用 cloudflare-module 部署为 Worker。",
        );
      }
      const cloudflare = isCloudflareWorkerPreset(options.preset);
      // 对外地址需包含 Nitro baseURL 与挂载前缀；handler route 仍只写 prefix，
      // 由 Nitro 路由层统一加上 baseURL，避免重复拼接。
      const publicPrefix = `${normalizeBasePath(options.baseURL)}${pathPrefix}`;

      const defaultConvexUrl = publicPrefix || "/";
      if (process.env.VULTRO_NITRO_VITE) {
        // 使用包装版 Vite 插件时暂存默认值，由 configResolved 在合并 .env 后补缺，
        // 避免直接写 process.env.VITE_CONVEX_URL 覆盖 .env 中的显式地址。
        process.env.VULTRO_CONVEX_URL_DEFAULT = defaultConvexUrl;
      } else if (!process.env.VITE_CONVEX_URL) {
        // 仅使用官方 nitro/vite 时没有可用的配置钩子，回退到原有进程环境注入。
        process.env.VITE_CONVEX_URL = defaultConvexUrl;
      }
      if (options.dev) printDevDashboard(nitro, publicPrefix);
      const runtimeFile = (path: string) =>
        fileURLToPath(new URL(`./runtime/${path}.ts`, import.meta.url));
      options.features.websocket = true;
      // 注册表前缀用于 Engine 生成的文件 URL 与 Core HTTP 前缀，需包含 baseURL；
      // Nitro handler route 仍只写 pathPrefix，由 Nitro 路由层添加 baseURL。
      options.virtual["#vultro/convex-registry"] = () =>
        renderConvexRegistry(options.rootDir, publicPrefix || "");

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
      // 开发环境在 HTML 页面 </head> 前插入托管 DevTools 单文件脚本；可显式关闭。
      if (options.dev && devtools) {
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
  let closed = false;
  let probeStarted = false;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let probeAbort: AbortController | undefined;
  let probeInterval = 100;
  let warnedSlowProbe = false;
  let watcher: ReturnType<typeof watch>;
  try {
    mkdirSync(directory, { recursive: true });
    watcher = watch(directory, { persistent: false }, (_event, changed) => {
      // 部分平台文件名可能为 null；只忽略明确不匹配的非空文件名。
      if (changed && changed !== filename) return;
      let dev: { pid?: number; url?: string } | undefined;
      try {
        dev = JSON.parse(readFileSync(join(directory, filename), "utf8")).dev;
      } catch {
        return;
      }
      // 另一个开发进程可能共用目录，避免把当前令牌关联到它的地址。
      if (dev?.pid !== process.pid || !dev.url) return;
      if (probeStarted) return;
      probeStarted = true;
      let localDeployment: URL;
      try {
        localDeployment = new URL(dev.url);
      } catch {
        nitro.logger.warn("dev server 地址无法解析，未输出 Dashboard 链接");
        watcher.close();
        return;
      }
      if (localDeployment.hostname === "0.0.0.0") {
        localDeployment.hostname = "127.0.0.1";
      }
      if (localDeployment.hostname === "[::]") {
        localDeployment.hostname = "[::1]";
      }
      localDeployment.pathname =
        localDeployment.pathname.replace(/\/+$/, "") + prefix;
      // 状态文件只记录本次 dev 进程实际监听的本地后端，不受 CONVEX_URL 影响。
      const backendUrl = localDeployment.href.replace(/\/+$/, "");

      let dashboardDeployment = new URL(localDeployment.href);
      if (process.env.CONVEX_URL) {
        try {
          dashboardDeployment = new URL(process.env.CONVEX_URL);
          if (dashboardDeployment.hostname === "0.0.0.0") {
            dashboardDeployment.hostname = "127.0.0.1";
          }
          if (dashboardDeployment.hostname === "[::]") {
            dashboardDeployment.hostname = "[::1]";
          }
          dashboardDeployment.pathname =
            dashboardDeployment.pathname.replace(/\/+$/, "") + prefix;
        } catch {
          nitro.logger.warn("CONVEX_URL 无法解析，Dashboard 链接使用本地地址");
        }
      }
      const dashboard = new URL(devDashboardOrigin);
      dashboard.searchParams.set("deploymentUrl", dashboardDeployment.href);
      // 兼容托管页面读取查询参数；未配置 token 时，local 只是协议占位值。
      dashboard.searchParams.set(
        "adminKey",
        process.env.CONVEX_ADMIN_TOKEN || "local",
      );
      // 日志中省略 adminKey，避免真实令牌进入终端或 CI 日志。
      const loggedDashboard = new URL(dashboard.href);
      loggedDashboard.searchParams.delete("adminKey");
      nitro.logger.info("Dashboard  " + loggedDashboard.href);

      // 监听地址写入不代表 worker 首次构建完成；探测 /health 成功后才发布 ready。
      const probeStartedAt = Date.now();
      const probe = async (): Promise<void> => {
        if (closed) return;
        let healthy = false;
        const controller = new AbortController();
        probeAbort = controller;
        const requestTimer = setTimeout(() => controller.abort(), 5_000);
        try {
          const response = await fetch(`${backendUrl}/health`, {
            signal: controller.signal,
          });
          await response.body?.cancel();
          healthy = response.ok;
        } catch {
          // 后端仍在首次构建、尚未开始监听或请求超时，稍后按退避重试。
        } finally {
          clearTimeout(requestTimer);
          if (probeAbort === controller) probeAbort = undefined;
        }
        if (closed) return;
        if (healthy) {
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
          return;
        }
        if (Date.now() - probeStartedAt >= 30_000 && !warnedSlowProbe) {
          warnedSlowProbe = true;
          nitro.logger.warn("仍在等待 Nitro 后端 /health 就绪，继续按退避重试");
        }
        const delay = probeInterval;
        probeInterval = Math.min(probeInterval * 2, 2_000);
        probeTimer = setTimeout(() => {
          probeTimer = undefined;
          void probe();
        }, delay);
      };
      void probe();
    });
  } catch (error) {
    // 状态发现只是辅助能力；inotify 耗尽或权限问题不能阻断 dev server 启动。
    nitro.logger.warn(
      `无法监听 Nitro 开发状态文件：${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  watcher.on("error", (error) => {
    closed = true;
    if (probeTimer) clearTimeout(probeTimer);
    probeAbort?.abort();
    nitro.logger.warn(
      `Nitro 开发状态监听失败：${error instanceof Error ? error.message : String(error)}`,
    );
    try {
      watcher.close();
    } catch {
      // watcher 可能已经关闭。
    }
  });
  const markStopped = () => {
    // 只更新本次进程写的状态，避免覆盖另一个正在运行的 dev server。
    if (!readyWritten) return;
    writeAgentStatusIfOwner(
      nitro.options.rootDir,
      process.pid,
      { ready: false, stopped: true },
      startedAt,
    );
  };
  // 信号监听器会取消默认退出行为；若没有其他处理器，标状态后重发信号退出。
  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    markStopped();
    process.off(signal, signal === "SIGINT" ? onSigint : onSigterm);
    if (process.listenerCount(signal) === 0) {
      process.kill(process.pid, signal);
    }
  };
  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");
  // SIGINT / SIGTERM / 正常退出都先把状态标成 stopped，MCP 不会误连已退出进程。
  process.once("exit", markStopped);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  nitro.hooks.hook("close", () => {
    closed = true;
    if (probeTimer) clearTimeout(probeTimer);
    probeAbort?.abort();
    watcher.close();
    markStopped();
    process.off("exit", markStopped);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  });
}
