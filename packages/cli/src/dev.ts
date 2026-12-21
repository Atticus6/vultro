/**
 * vultro dev：不依赖 Nitro 的独立 Bun 后端开发服务。
 *
 * 流程：
 * 1. 通过 target.ts 执行 codegen 并生成 .vultro/dev/entry.ts；
 * 2. 用 Rolldown 打包成 .vultro/dev/index.js；
 * 3. 用 Bun 子进程执行该 target JS 文件（CLI 本身可在 Node 下运行，但 dev
 *    产物依赖 Bun 运行时）；
 * 4. 监听 convex/ 变化，重新构建 target 并重启子进程。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliOptions } from "./args.ts";
import { readAgentStatus, writeAgentStatus } from "./agent-status.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";
import { buildTarget, resolveCliPrefix, type TargetBuildResult } from "./target.ts";

/** 默认开发端口；独立于 Nitro。 */
export const DEFAULT_DEV_PORT = 3100;
/** 默认监听地址。 */
const DEFAULT_DEV_HOST = "127.0.0.1";
/** 生成入口与 target JS 的目录。 */
const DEV_DIR = join(".vultro", "dev");

interface DevEnv {
  host: string;
  port: number;
  prefix: string;
  adminToken?: string;
  deploymentUrl?: string;
  dbPathConfig: string;
  dashboardUrl?: string | false;
}

/** 编译 dev target JS：入口与产物都放在 .vultro/dev，使用内联 sourcemap。 */
function buildDevTarget(
  rootDir: string,
  options: CliOptions,
  prefix: string,
): Promise<TargetBuildResult> {
  const runtimeFile = fileURLToPath(new URL("./dev-runtime.ts", import.meta.url));
  return buildTarget({
    rootDir,
    outDir: DEV_DIR,
    prefix,
    runtime: {
      file: runtimeFile,
      exportName: "startDevServer",
      source: "dev",
    },
    codegen: options.codegen !== false,
    sourcemap: "inline",
  });
}

function normalizedHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "[::]") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 启动独立 dev：构建 target JS 并用子进程执行。 */
export async function runDev(options: CliOptions): Promise<number> {
  const rootDir = findProjectDir(options.dir);
  const host = options.devHost || DEFAULT_DEV_HOST;
  const port = options.devPort ?? DEFAULT_DEV_PORT;
  const normalizedPrefix = resolveCliPrefix();
  const adminToken =
    process.env.CONVEX_ADMIN_TOKEN ?? process.env.VULTRO_ADMIN_TOKEN ?? undefined;
  const deploymentUrl = process.env.CONVEX_URL || process.env.VULTRO_URL || undefined;
  const persisted = options.persist !== false;
  const dbPathConfig =
    process.env.CONVEX_SQLITE_PATH ||
    (persisted ? ".vultro/data/convex.sqlite" : ":memory:");
  const dbPathDisplay =
    dbPathConfig === ":memory:" ? ":memory:" : resolve(rootDir, dbPathConfig);
  const env: DevEnv = {
    host,
    port,
    prefix: normalizedPrefix,
    adminToken,
    deploymentUrl,
    dbPathConfig,
    dashboardUrl: options.dashboardUrl,
  };
  const backendUrl =
    `http://${normalizedHost(host)}:${port}${normalizedPrefix}`.replace(/\/+$/, "");

  const childEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    VULTRO_DEV_HOST: env.host,
    VULTRO_DEV_PORT: String(env.port),
    VULTRO_DEV_PREFIX: env.prefix,
    VULTRO_DEV_DB_PATH: env.dbPathConfig,
    ...(env.adminToken ? { VULTRO_DEV_ADMIN_TOKEN: env.adminToken } : {}),
    ...(env.deploymentUrl ? { VULTRO_DEV_DEPLOYMENT_URL: env.deploymentUrl } : {}),
  };

  let watcher: FSWatcher | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let currentChild: ChildProcess | undefined;
  let lastChildPid: number | undefined;
  const stopping = new WeakSet<object>();
  const childExits = new WeakMap<ChildProcess, Promise<number>>();
  let closing = false;
  let reloading = false;
  let reloadAgain = false;
  let resolveDone!: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const markStoppedIfOurs = (): void => {
    const status = readAgentStatus(rootDir);
    if (
      status &&
      !status.stopped &&
      lastChildPid !== undefined &&
      status.pid === lastChildPid
    ) {
      writeAgentStatus(rootDir, { ready: false, stopped: true });
    }
  };

  const stopChild = async (): Promise<void> => {
    const child = currentChild;
    if (!child) return;
    currentChild = undefined;
    stopping.add(child);
    try {
      child.kill("SIGTERM");
    } catch {
      // 进程可能已退出
    }
    const exitPromise = childExits.get(child) ?? Promise.resolve(0);
    const exited = await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2500)),
    ]);
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
      await exitPromise.catch(() => undefined);
    }
    markStoppedIfOurs();
  };

  const spawnChild = (targetFile: string): ChildProcess => {
    // CLI 跑在 Bun 下时直接用当前 bun 可执行文件；跑在 Node 下时从 PATH 找 bun。
    const bunCommand = process.versions.bun ? process.execPath : "bun";
    const child = spawn(bunCommand, [targetFile], {
      cwd: rootDir,
      env: childEnv,
      stdio: "inherit",
    });
    const exited = new Promise<number>((resolveExit) => {
      child.once("exit", (code) => resolveExit(code ?? 1));
      child.once("error", (error) => {
        console.error(
          localize(
            `✖ Failed to start Bun dev process: ${errorMessage(error)}`,
            `✖ 启动 Bun 开发进程失败：${errorMessage(error)}`,
          ),
        );
        resolveExit(1);
      });
    });
    childExits.set(child, exited);
    lastChildPid = child.pid;
    void exited.then((code) => {
      if (stopping.has(child)) return;
      if (currentChild !== child) return;
      currentChild = undefined;
      if (!closing) {
        console.error(
          localize(
            `✖ Backend process exited (code ${code})`,
            `✖ 后端进程已退出（退出码 ${code}）`,
          ),
        );
        markStoppedIfOurs();
        void shutdown(code === 0 ? 1 : code);
      }
    });
    return child;
  };

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (closing) return;
    closing = true;
    if (reloadTimer) clearTimeout(reloadTimer);
    watcher?.close();
    await stopChild();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    resolveDone(exitCode);
  };
  const onSignal = (): void => {
    void shutdown(0);
  };

  const scheduleReload = (): void => {
    if (closing) return;
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      void reload();
    }, 120);
  };

  const reload = async (): Promise<void> => {
    if (closing) return;
    if (reloading) {
      reloadAgain = true;
      return;
    }
    reloading = true;
    try {
      const { targetFile } = await buildDevTarget(rootDir, options, normalizedPrefix);
      if (closing) return;
      await stopChild();
      if (closing) return;
      currentChild = spawnChild(targetFile);
      console.log(localize("➜ Backend reloaded", "➜ 后端已重新加载"));
    } catch (error) {
      console.error(
        localize(
          `✖ reload failed: ${errorMessage(error)}`,
          `✖ 重新加载失败：${errorMessage(error)}`,
        ),
      );
    } finally {
      reloading = false;
      if (reloadAgain && !closing) {
        reloadAgain = false;
        scheduleReload();
      }
    }
  };

  try {
    const { targetFile } = await buildDevTarget(rootDir, options, normalizedPrefix);
    currentChild = spawnChild(targetFile);

    console.log(localize(`➜ Backend: ${backendUrl}`, `➜ 后端: ${backendUrl}`));
    console.log(
      localize(
        `➜ Target: ${relative(rootDir, targetFile)}`,
        `➜ 目标文件: ${relative(rootDir, targetFile)}`,
      ),
    );
    console.log(localize(`➜ Data: ${dbPathDisplay}`, `➜ 数据: ${dbPathDisplay}`));
    const dashboard = dashboardLink(options, backendUrl, adminToken);
    if (dashboard) {
      console.log(localize(`➜ Dashboard: ${dashboard}`, `➜ 控制台: ${dashboard}`));
    }

    const convexDir = join(rootDir, "convex");
    if (existsSync(convexDir)) {
      try {
        watcher = watch(convexDir, { recursive: true }, (_event, filename) => {
          const name = filename ? String(filename) : "";
          if (name.includes("_generated") || name.includes("node_modules")) {
            return;
          }
          scheduleReload();
        });
      } catch (error) {
        console.warn(
          localize(
            `! File watch unavailable: ${errorMessage(error)}`,
            `! 无法监听文件变化：${errorMessage(error)}`,
          ),
        );
      }
    }
  } catch (error) {
    watcher?.close();
    await stopChild();
    throw error;
  }

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return await finished;
}
