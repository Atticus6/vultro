import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { renderWorkerdCapnp, type WorkerdCapnpOptions } from "./capnp.ts";

/**
 * ============================================================================
 * workerd 进程启动与二进制解析
 * ============================================================================
 */

/** 启动 `workerd` 的选项。 */
export interface StartWorkerdOptions {
  /** 写入 `workerd.capnp` 的路径。 */
  capnpPath: string;
  /** Cap'n Proto 配置选项；提供后会自动渲染并写入 `capnpPath`。 */
  capnp?: WorkerdCapnpOptions;
  /** 可选自定义 `workerd` 二进制路径（默认解析 `VULTRO_WORKERD_BIN` 或内置 `workerd`）。 */
  binaryPath?: string;
  /** 子进程工作目录，默认 `.capnp` 所在目录。 */
  cwd?: string;
  /** 附加环境变量。 */
  env?: Record<string, string>;
  /** 启动超时（毫秒），默认 15000。 */
  startupTimeoutMs?: number;
  /** 日志回调（默认静默，避免测试输出噪音）。 */
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

/** 运行中的 `workerd` 实例句柄。 */
export interface WorkerdInstance {
  readonly port: number;
  readonly url: string;
  readonly pid: number;
  readonly capnpPath: string;
  readonly binaryPath: string;
  readonly exited: Promise<number | null>;
  stop(): Promise<void>;
}

/**
 * 解析 `workerd` 可执行文件路径。
 *
 * 顺序：显式 `binaryPath` → `VULTRO_WORKERD_BIN` → npm 包 `workerd` → `PATH`。
 */
export function resolveWorkerdBinary(binaryPath?: string, cwd = process.cwd()): string {
  const baseDir = resolve(cwd);
  if (binaryPath) {
    const resolved = resolve(baseDir, binaryPath);
    if (!existsSync(resolved)) {
      throw new Error(`指定的 workerd 二进制不存在：${resolved}`);
    }
    return resolved;
  }

  const envBin = process.env.VULTRO_WORKERD_BIN?.trim();
  if (envBin) {
    const resolved = resolve(baseDir, envBin);
    if (!existsSync(resolved)) {
      throw new Error(`VULTRO_WORKERD_BIN 指向的文件不存在：${resolved}`);
    }
    return resolved;
  }

  for (const anchor of [join(baseDir, "package.json"), import.meta.url]) {
    try {
      const require = createRequire(anchor);
      const loaded = require("workerd") as string | { default?: string };
      const bin = typeof loaded === "string" ? loaded : loaded?.default;
      if (bin && existsSync(bin)) return bin;
    } catch {
      // 当前作用域找不到时继续回退。
    }
  }

  const exe = process.platform === "win32" ? "workerd.exe" : "workerd";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    "未找到 workerd 可执行文件；请确认已安装 workerd 依赖或设置 VULTRO_WORKERD_BIN。",
  );
}

/**
 * 启动 `workerd serve`，通过 `--control-fd=3` 获取真实监听端口后返回句柄。
 */
export async function startWorkerd(
  options: StartWorkerdOptions,
): Promise<WorkerdInstance> {
  const capnpPath = resolve(options.capnpPath);
  if (options.capnp) {
    mkdirSync(dirname(capnpPath), { recursive: true });
    writeFileSync(capnpPath, renderWorkerdCapnp(options.capnp), "utf8");
  }

  const binaryPath = resolveWorkerdBinary(options.binaryPath, options.cwd);
  const useControlFd = process.platform !== "win32";
  const args = [
    "serve",
    "--experimental",
    ...(useControlFd ? ["--control-fd=3"] : []),
    capnpPath,
    "config",
  ];

  const proc = spawn(binaryPath, args, {
    cwd: options.cwd ?? dirname(capnpPath),
    stdio: useControlFd ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(options.env ?? {}) },
  });

  const stderrLines: string[] = [];
  const pipeLogs = (stream: "stdout" | "stderr", readable: Readable | null) => {
    if (!readable) return;
    let buf = "";
    readable.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (stream === "stderr" && line) {
          stderrLines.push(line);
          if (stderrLines.length > 30) stderrLines.shift();
        }
        options.onLog?.(stream, line);
        nl = buf.indexOf("\n");
      }
    });
  };
  pipeLogs("stdout", proc.stdout);
  pipeLogs("stderr", proc.stderr);

  const exited = new Promise<number | null>((resolveExit) => {
    proc.once("exit", (code) => resolveExit(code));
  });

  const timeoutMs = options.startupTimeoutMs ?? 15_000;
  let port: number;
  try {
    if (useControlFd && proc.stdio[3]) {
      port = await waitControlListen(
        proc.stdio[3] as Readable,
        proc,
        timeoutMs,
        stderrLines,
      );
    } else {
      port = inferPort(options.capnp?.listenAddress) ?? 8790;
      await waitBriefAlive(proc, 400, stderrLines);
    }
  } catch (error) {
    await killProc(proc);
    throw error;
  }

  let stopped = false;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    pid: proc.pid ?? 0,
    capnpPath,
    binaryPath,
    exited,
    async stop() {
      if (stopped) return;
      stopped = true;
      await killProc(proc);
    },
  };
}

function inferPort(address: string | undefined): number | undefined {
  if (!address) return undefined;
  const match = /:(\d+)$/.exec(address);
  if (!match?.[1]) return undefined;
  const num = Number(match[1]);
  return num > 0 ? num : undefined;
}

function waitControlListen(
  stream: Readable,
  proc: ChildProcess,
  timeoutMs: number,
  stderrLines: string[],
): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    let buffer = "";
    let settled = false;
    const finish = (err?: Error, port?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("data", onData);
      proc.off("exit", onExit);
      proc.off("error", onError);
      if (err) rejectPort(err);
      else resolvePort(port!);
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `workerd 启动超时（${timeoutMs}ms）${stderrLines.length ? `：\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    }, timeoutMs);

    const onExit = (code: number | null) => {
      finish(
        new Error(
          `workerd 意外退出（退出码 ${code ?? "unknown"}）${stderrLines.length ? `：\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    };
    const onError = (err: Error) => finish(err);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            const event = JSON.parse(line) as { event?: string; port?: number };
            if (event.event === "listen" && typeof event.port === "number") {
              finish(undefined, event.port);
              return;
            }
          } catch {
            // 忽略非 JSON 行。
          }
        }
        nl = buffer.indexOf("\n");
      }
    };

    stream.on("data", onData);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });
}

function waitBriefAlive(
  proc: ChildProcess,
  ms: number,
  stderrLines: string[],
): Promise<void> {
  return new Promise((resolveAlive, rejectAlive) => {
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolveAlive();
    }, ms);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      rejectAlive(
        new Error(
          `workerd 启动失败（退出码 ${code ?? "unknown"}）：${stderrLines.join("\n")}`,
        ),
      );
    };
    proc.once("exit", onExit);
  });
}

async function killProc(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.killed) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  await new Promise<void>((resolveStop) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveStop();
    };
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish();
    }, 3000);
    proc.once("exit", finish);
  });
}
