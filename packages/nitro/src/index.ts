/** 注册 Convex 运行时及协议路由，并按 Nitro preset 选择 Node、Bun 或 Cloudflare Worker 实现。 */
import { mkdirSync, readFileSync, watch } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePathPrefix } from "@vultro/core";
import type { Nitro } from "nitro/types";
import type { NitroModule } from "nitro/types";
import { readAgentStatus, writeAgentStatus } from "./agent-status";
import { renderConvexRegistry } from "./registry";
import { devDashboardOrigin } from "./runtime/dev-access";

/** Cloudflare Worker 预设下自动生成的 Wrangler 绑定配置。 */
export interface vultroNitroCloudflareOptions {
  /** R2 binding 名称，默认 `VULTRO_R2`。 */
  r2Binding?: string;
  /** 自动写入 Wrangler 配置的 R2 bucket 名，默认 `<worker-name>-files`。 */
  r2Bucket?: string;
}

/** 模块选项。prefix 是挂载全部 Convex 协议路由的路径，省略时挂载在站点根路径。 */
export interface vultroNitroOptions {
  prefix?: string;
  /** Cloudflare Worker 预设下的 DO / R2 配置覆盖。 */
  cloudflare?: vultroNitroCloudflareOptions;
}

/** 判断 Nitro preset 是否属于 Cloudflare Worker 运行时（排除纯静态 Pages 预设）。 */
export function isCloudflareWorkerPreset(preset: string | undefined): boolean {
  const normalized = (preset ?? "").toLowerCase().replace(/_/g, "-");
  return normalized.startsWith("cloudflare") && !normalized.endsWith("-static");
}

/** 从 package.json / 目录名生成合法的 R2 bucket 默认名。 */
function defaultBucketName(
  nitro: Nitro,
  wrangler: Record<string, unknown>,
): string {
  let source = typeof wrangler.name === "string" ? wrangler.name : "";
  if (!source) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(nitro.options.rootDir, "package.json"), "utf8"),
      ) as { name?: unknown };
      if (typeof pkg.name === "string")
        source = pkg.name.split("/").pop() ?? "";
    } catch {
      // 没有 package.json 时回退到项目目录名。
    }
  }
  if (!source) source = basename(nitro.options.rootDir);
  const safe = source
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${safe || "vultro"}-files`;
}

/**
 * 为 Cloudflare Worker 预设补齐运行时所需的绑定：
 * - Nitro 内置 `$DurableObject` 类（SQLite 存储）及对应 migration；
 * - 供文件存储使用的 R2 bucket binding（默认 VULTRO_R2）。
 */
function configureCloudflare(
  nitro: Nitro,
  options: vultroNitroCloudflareOptions = {},
): void {
  const cf = (nitro.options.cloudflare ??= {});
  const wrangler = (cf.wrangler ??= {}) as Record<string, any>;

  const durableObjects = (wrangler.durable_objects ??= {}) as {
    bindings?: Array<Record<string, unknown>>;
  };
  const bindings = (durableObjects.bindings ??= []);
  if (!bindings.some((binding) => binding.class_name === "$DurableObject")) {
    // 绑定名与类名都用 Nitro 约定的 $DurableObject；crossws 也靠它做 WS 转发。
    bindings.push({ name: "$DurableObject", class_name: "$DurableObject" });
  }

  const migrations = (wrangler.migrations ??= []) as Array<{
    tag?: string;
    new_sqlite_classes?: string[];
  }>;
  if (
    !migrations.some((migration) =>
      migration.new_sqlite_classes?.includes("$DurableObject"),
    )
  ) {
    migrations.push({
      tag: "vultro-do-sqlite-v1",
      new_sqlite_classes: ["$DurableObject"],
    });
  }

  const r2Binding = options.r2Binding ?? "VULTRO_R2";
  const r2Buckets = (wrangler.r2_buckets ??= []) as Array<{
    binding?: string;
    bucket_name?: string;
  }>;
  if (!r2Buckets.some((bucket) => bucket.binding === r2Binding)) {
    r2Buckets.push({
      binding: r2Binding,
      bucket_name: options.r2Bucket ?? defaultBucketName(nitro, wrangler),
    });
  }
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
      if (cloudflare) configureCloudflare(nitro, cloudflareOptions);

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

      if (!cloudflare) {
        // 开发服务的运行时跟随 Vite 进程，生产产物则按选定的 Nitro preset 链接 SQLite。
        const bun = options.dev
          ? Boolean(process.versions.bun)
          : options.preset === "bun";
        options.alias["#vultro/sqlite"] = fileURLToPath(
          import.meta.resolve(bun ? "@vultro/cli/sqlite-bun" : "@vultro/cli/sqlite-node"),
        );
      }

      // 依赖 Convex 的应用启动插件需在引擎初始化完成后运行。
      // Cloudflare 在 DO 初始化 hook 中懒创建引擎，避免 Worker isolate 直接访问 DO SQLite。
      options.plugins.unshift(
        runtimeFile(cloudflare ? "cloudflare/plugin" : "plugin"),
      );
      options.handlers.push({
        route: pathPrefix + "/api/:version/sync",
        handler: runtimeFile(cloudflare ? "cloudflare/sync" : "sync"),
        ws: true,
      });
      // HTTP actions 在协议前缀下继续通过 /_http 区分，避免接管页面路由。
      const http = runtimeFile(cloudflare ? "cloudflare/http" : "http");
      for (const route of [
        "/api/**",
        "/_http/**",
        "/_storage/**",
        "/health",
        "/.well-known/jwks.json",
      ]) {
        options.handlers.push({ route: pathPrefix + route, handler: http });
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
