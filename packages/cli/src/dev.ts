/** vultro dev：用 Nitro 开发服务器监听 HTTP、WebSocket 并管理热重载。 */
import { watch } from "node:fs";
import { join, resolve } from "node:path";
import { build, createDevServer, prepare } from "nitro/builder";
import { getRequestIP } from "nitro/h3";
import { readAgentStatus, writeAgentStatus } from "./agent-status.ts";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
import { createBackendNitro } from "./nitro-backend.ts";
import { findProjectDir } from "./project.ts";
import { displayHost } from "./server-runtime-common.ts";
import { resolveCliPrefix, writeRegistry } from "./registry.ts";

/** CLI 独立开发服务的默认端口。 */
export const DEFAULT_DEV_PORT = 3100;

/** 生成 Dashboard 链接，保留命令行覆盖和关闭选项。 */
function dashboardLink(
  options: CliOptions,
  backendUrl: string,
  adminToken?: string,
): string | undefined {
  if (options.dashboardUrl === false) return undefined;
  const base =
    options.dashboardUrl ??
    process.env.DASHBOARD_URL ??
    "https://dashboard-embedded.vultro.app/";
  const url = new URL(base);
  url.searchParams.set("deploymentUrl", backendUrl);
  url.searchParams.set("adminKey", adminToken || "local");
  return url.href;
}

/** 启动 Nitro 开发服务器，收到 SIGINT / SIGTERM 后释放监听和运行时。 */
export async function runDev(options: CliOptions): Promise<number> {
  const runtime = options.runtime ?? "bun";
  // Nitro 的 Miniflare runner 固定持久化 DO 和 R2。避免接受 --no-persist 却仍写入磁盘。
  if (runtime === "cloudflare" && !options.persist) {
    throw new Error(
      localize(
        "Cloudflare dev does not support --no-persist",
        "Cloudflare 开发模式不支持 --no-persist",
      ),
    );
  }
  const rootDir = findProjectDir(options.dir);
  const host = options.devHost || "127.0.0.1";
  const port = options.devPort ?? DEFAULT_DEV_PORT;
  const prefix = resolveCliPrefix();
  const adminToken = process.env.CONVEX_ADMIN_TOKEN ?? process.env.VULTRO_ADMIN_TOKEN;
  const deploymentUrl = process.env.CONVEX_URL || process.env.VULTRO_URL;
  const devDir = join(rootDir, ".vultro", "dev", runtime);
  const generateRegistry = () =>
    writeRegistry(rootDir, devDir, prefix, options.codegen);
  const entryFile = await generateRegistry();
  const nitro = await createBackendNitro(
    rootDir,
    runtime,
    entryFile,
    {
      dev: true,
      output: { dir: join(devDir, "output") },
      // 明确指定 runner，目标运行时不随执行 CLI 的解释器变化。
      devServer: {
        runner:
          runtime === "cloudflare"
            ? "miniflare"
            : runtime === "node"
              ? "node-process"
              : "bun-process",
        devtoolsJson: false,
      },
      devHandlers: [
        {
          route: "/**",
          middleware: true,
          handler(event) {
            // worker 的连接来自 Nitro 代理；显式传递代理收到的真实对端地址，覆盖客户端同名值。
            event.req.headers.set(
              "x-vultro-client-ip",
              getRequestIP(event) ?? "unknown",
            );
          },
        },
      ],
      // workerd 不继承 CLI 的环境变量，只转交后端使用的显式配置。
      ...(runtime === "cloudflare" && {
        cloudflare: {
          wrangler: {
            vars: {
              ...(adminToken ? { CONVEX_ADMIN_TOKEN: adminToken } : {}),
              ...(deploymentUrl ? { CONVEX_URL: deploymentUrl } : {}),
            },
          },
        },
      }),
      virtual: {
        "#vultro-cli/settings": `export default ${JSON.stringify({ rootDir, memory: !options.persist })};`,
      },
      rolldownConfig: {
        plugins: [
          {
            name: "vultro-registry",
            async buildStart() {
              await generateRegistry();
            },
          },
        ],
      },
    },
    prefix,
  );
  const devServer = createDevServer(nitro);
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
  const startedAt = new Date().toISOString();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await prepare(nitro);
    // 后端就绪后由 CLI 输出包含挂载前缀的地址，避免重复打印原始监听地址。
    const server = devServer.listen({ hostname: host, port, silent: true });
    await server.ready();
    // Nitro 会监听已导入的文件；新增或删除模块要触发完整重扫，更新静态注册表。
    watcher = watch(join(rootDir, "convex"), { recursive: true }, (event, filename) => {
      if (
        event !== "rename" ||
        !filename ||
        /(?:^|[\\/])(?:_generated|node_modules)(?:[\\/]|$)/.test(filename)
      )
        return;
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        void Promise.resolve(nitro.hooks.callHook("build:reload")).catch((error) =>
          nitro.logger.error(error),
        );
      }, 120);
    });
    await build(nitro);
    const origin = new URL(server.url ?? `http://${displayHost(host)}:${port}`);
    origin.hostname = displayHost(origin.hostname);
    const backendUrl = origin.origin + prefix;
    // 端口绑定成功之后还要等 Nitro worker 和数据库初始化完毕，再让 MCP 自动发现。
    const ready = await Promise.race([
      devServer.fetch(new Request(backendUrl + "/health")),
      stopped,
    ]);
    if (!ready) return 0;
    await ready.body?.cancel();
    if (!ready.ok)
      throw new Error(localize("Nitro backend failed to start", "Nitro 后端启动失败"));
    writeAgentStatus(rootDir, {
      pid: process.pid,
      startedAt,
      runtime,
      backendUrl,
      ready: true,
      stopped: false,
    });
    console.log(localize(`➜ Backend: ${backendUrl}`, `➜ 后端: ${backendUrl}`));
    const configuredDb =
      process.env.CONVEX_SQLITE_PATH ||
      (options.persist ? ".vultro/data/convex.sqlite" : ":memory:");
    const dataPath =
      runtime === "cloudflare"
        ? join(rootDir, ".wrangler", "state", "v3")
        : configuredDb === ":memory:"
          ? configuredDb
          : resolve(rootDir, configuredDb);
    console.log(localize(`➜ Data: ${dataPath}`, `➜ 数据: ${dataPath}`));
    const dashboard = dashboardLink(options, backendUrl, adminToken);
    if (dashboard)
      console.log(localize(`➜ Dashboard: ${dashboard}`, `➜ 控制台: ${dashboard}`));
    await stopped;
    return 0;
  } finally {
    clearTimeout(reloadTimer);
    watcher?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    const status = readAgentStatus(rootDir);
    try {
      if (status?.pid === process.pid && status.startedAt === startedAt) {
        writeAgentStatus(rootDir, { ready: false, stopped: true });
      }
    } finally {
      await nitro.close();
    }
  }
}
