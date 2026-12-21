/**
 * vultro start：启动 vultro build 生成的产物。
 *
 * 根据 outDir/meta.json 自动识别产物对应的 Bun / Node 运行时，也允许用
 * `--runtime bun|node` 显式指定并校验与产物一致。产物以子进程方式运行，
 * stdio 继承当前终端，环境变量与信号转发给子进程。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { CliOptions } from "./args.ts";
import {
  DEFAULT_BUILD_OUT_DIR,
  defaultBuildRuntime,
  readBuildMeta,
  targetFileForRuntime,
  type BuildRuntime,
} from "./build-meta.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";

/** 把未知错误转成可打印文本。 */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 解析执行产物要用的可执行文件：Bun 产物用 bun，Node 产物用 node。 */
function runtimeExecutable(runtime: BuildRuntime): string {
  if (runtime === "bun") {
    return typeof Bun !== "undefined" ? process.execPath : "bun";
  }
  return process.versions.bun ? "node" : process.execPath;
}

/** 从 `node --version` 输出里解析主次版本号。 */
function parseNodeVersion(output: string): { major: number; minor: number } | null {
  const match = /v?(\d+)\.(\d+)/.exec(output);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/** 校验运行时命令存在；Node 额外要求 >=22.5（node:sqlite 最低版本）。 */
function ensureRuntimeAvailable(
  runtime: BuildRuntime,
  executable: string,
): { ok: true } | { ok: false; message: string } {
  const probe = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (probe.error || probe.status !== 0) {
    return {
      ok: false,
      message: localize(
        `✗ ${runtime} executable not found (${executable}). Install ${runtime} or rebuild with the other runtime.`,
        `✗ 找不到 ${runtime} 可执行文件（${executable}）。请安装 ${runtime}，或改用另一个运行时重新构建。`,
      ),
    };
  }
  if (runtime === "node") {
    const version = parseNodeVersion(`${probe.stdout ?? ""}${probe.stderr ?? ""}`);
    if (!version || version.major < 22 || (version.major === 22 && version.minor < 5)) {
      return {
        ok: false,
        message: localize(
          `✗ Node.js >= 22.5.0 is required to start a node build (found ${(probe.stdout ?? "").trim() || "unknown"}).`,
          `✗ 启动 node 产物需要 Node.js >= 22.5.0（当前 ${(probe.stdout ?? "").trim() || "unknown"}）。`,
        ),
      };
    }
  }
  return { ok: true };
}

/** 启动子进程并等待退出，转发 SIGINT / SIGTERM，返回退出码。 */
async function runChildProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<number> {
  return await new Promise<number>((resolveExit, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    const onSigint = (): void => {
      if (!child.killed) child.kill("SIGINT");
    };
    const onSigterm = (): void => {
      if (!child.killed) child.kill("SIGTERM");
    };
    const cleanup = (): void => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      if (signal) resolveExit(1);
      else resolveExit(code ?? 0);
    });
  });
}

/** 运行 vultro start，返回进程退出码。 */
export async function runStartCommand(options: CliOptions): Promise<number> {
  try {
    if (options.runtime === "cloudflare") {
      throw new Error(
        localize(
          'vultro start only supports the "bun" and "node" runtimes; use vultro dev --cloudflare for local development.',
          "vultro start 只支持 bun 和 node 运行时；Cloudflare 本地开发请使用 vultro dev --cloudflare。",
        ),
      );
    }

    const rootDir = findProjectDir(options.dir);
    const outDir = resolve(rootDir, options.outDir ?? DEFAULT_BUILD_OUT_DIR);
    const meta = readBuildMeta(outDir);
    if (meta?.runtime === "cloudflare") {
      throw new Error(
        localize(
          "This build targets Cloudflare Workers. Use vultro dev --cloudflare for local development.",
          "此产物面向 Cloudflare Workers，本地开发请使用 vultro dev --cloudflare。",
        ),
      );
    }
    const explicitRuntime =
      options.runtime === "bun" || options.runtime === "node"
        ? options.runtime
        : undefined;
    const runtime: BuildRuntime =
      explicitRuntime ?? meta?.runtime ?? defaultBuildRuntime();

    if (explicitRuntime && meta && meta.runtime !== explicitRuntime) {
      throw new Error(
        localize(
          `Build in ${relative(rootDir, outDir) || "."} targets ${meta.runtime}, not ${explicitRuntime}. Run vultro build --runtime ${explicitRuntime} first.`,
          `${relative(rootDir, outDir) || "."} 中的产物是 ${meta.runtime} 运行时构建的，不是 ${explicitRuntime}。请先运行 vultro build --runtime ${explicitRuntime}。`,
        ),
      );
    }

    const targetName = meta?.target ?? targetFileForRuntime(runtime);
    const targetPath = resolve(outDir, targetName);
    if (!existsSync(targetPath)) {
      const label = relative(rootDir, targetPath) || targetPath;
      throw new Error(
        localize(
          `No ${runtime} build found at ${label}. Run vultro build --runtime ${runtime} first.`,
          `没有找到 ${runtime} 构建产物：${label}。请先运行 vultro build --runtime ${runtime}。`,
        ),
      );
    }

    const executable = runtimeExecutable(runtime);
    const availability = ensureRuntimeAvailable(runtime, executable);
    if (!availability.ok) throw new Error(availability.message);

    const env: NodeJS.ProcessEnv = { ...process.env };
    if (options.devPort !== undefined) env.VULTRO_PORT = String(options.devPort);
    if (options.devHost !== undefined) env.VULTRO_HOST = options.devHost;

    const args =
      runtime === "node"
        ? ["--disable-warning=ExperimentalWarning", targetPath]
        : [targetPath];

    if (!options.json) {
      const label = relative(rootDir, targetPath) || targetPath;
      console.log(
        localize(
          `➜ Starting ${runtime} server: ${label}`,
          `➜ 正在启动 ${runtime} 服务：${label}`,
        ),
      );
    }
    return await runChildProcess(executable, args, { cwd: rootDir, env });
  } catch (error) {
    if (options.json) {
      console.log(JSON.stringify({ ok: false, error: errorMessage(error) }, null, 2));
    } else {
      console.error(
        localize(
          `✗ start failed: ${errorMessage(error)}`,
          `✗ start 失败：${errorMessage(error)}`,
        ),
      );
    }
    return 1;
  }
}
