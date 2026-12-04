import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer } from "node:net";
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
    // PATH 里可能出现相对目录（如 `./bin`）；必须先 resolve 成绝对路径再判断，
    // 否则子进程在其它 cwd 下启动时同一个相对路径会失效。
    const candidate = resolve(dir, exe);
    // 候选必须是可执行的普通文件：目录里名为 `workerd` 的子目录、或没有
    // 执行权限的文件都要跳过，继续尝试后面的 PATH 条目。
    // （Windows 没有 X_OK 语义，accessSync 的 X_OK 退化为存在性检查。）
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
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
  const binaryPath = resolveWorkerdBinary(options.binaryPath, options.cwd);
  const useControlFd = process.platform !== "win32";

  let effectiveCapnp = options.capnp;
  let explicitHost = "127.0.0.1";
  let explicitPort: number | undefined;
  if (!useControlFd) {
    if (effectiveCapnp) {
      explicitHost = extractHost(effectiveCapnp.listenAddress) ?? "127.0.0.1";
      explicitPort = inferPort(effectiveCapnp.listenAddress);
      if (!explicitPort) {
        explicitPort = await allocateFreePort(explicitHost);
        effectiveCapnp = {
          ...effectiveCapnp,
          listenAddress: `${explicitHost}:${explicitPort}`,
        };
      }
    } else {
      const fromFile = inferAddressFromCapnpFile(capnpPath);
      if (!fromFile?.port) {
        throw new Error(
          "当前平台不支持 --control-fd；使用已有 workerd.capnp 时请显式配置非 0 监听端口，或通过 capnp 选项传入配置。",
        );
      }
      explicitHost = fromFile.host ?? "127.0.0.1";
      explicitPort = fromFile.port;
    }
  }

  if (effectiveCapnp) {
    mkdirSync(dirname(capnpPath), { recursive: true });
    writeFileSync(capnpPath, renderWorkerdCapnp(effectiveCapnp), "utf8");
  }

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
  const pushStderrLine = (line: string) => {
    if (!line) return;
    stderrLines.push(line);
    if (stderrLines.length > 30) stderrLines.shift();
  };
  // 始终挂载持久化 error 监听，避免 Windows 启动失败或运行时信号错误成为未捕获异常。
  proc.on("error", (error) => {
    const message = formatProcessError(error, binaryPath);
    pushStderrLine(message);
    options.onLog?.("stderr", message);
  });

  const pipeLogs = (stream: "stdout" | "stderr", readable: Readable | null) => {
    if (!readable) return;
    let buf = "";
    readable.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (stream === "stderr") pushStderrLine(line);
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
      port = explicitPort!;
      await waitTcpListen(explicitHost, port, proc, timeoutMs, stderrLines, binaryPath);
    }
  } catch (error) {
    try {
      await killProc(proc);
    } catch {
      // 清理失败时保留原始启动错误。
    }
    throw error;
  }

  // 监听 host 取自 capnp 配置（control-fd 模式下端口由 workerd 上报，
  // host 仍在配置里）；没有 capnp 选项（外部配置文件）时退回回环地址。
  const listenHost =
    (effectiveCapnp ? extractHost(effectiveCapnp.listenAddress) : undefined) ??
    explicitHost;

  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  // 进程退出兜底钩子：Vite 的信号处理可能在异步 stop() 完成前直接
  // process.exit()，同步 SIGKILL 保证不留下占用端口 / 数据目录锁的
  // 孤儿 workerd。子进程正常退出后立即移除，避免钩子常驻。
  const exitHook = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // 未 spawn 成功或已退出：无需处理。
    }
  };
  process.once("exit", exitHook);
  proc.once("exit", () => process.off("exit", exitHook));
  return {
    port,
    // URL 必须指向真实监听地址：按 capnp 配置的监听 host 构造，
    // IPv6 host 加方括号，通配监听（0.0.0.0 / ::）回退为回环地址。
    url: `http://${formatUrlHost(listenHost)}:${port}`,
    pid: proc.pid ?? 0,
    capnpPath,
    binaryPath,
    exited,
    async stop() {
      // 并发调用必须等待同一个 shutdown promise：如果第二个调用方看到
      // `stopped` 就直接返回，它可能在旧进程还占着端口时启动替代实例。
      if (!stopPromise) {
        stopped = true;
        stopPromise = killProc(proc);
      }
      await stopPromise;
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

function extractHost(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const match = /^(.*):(\d+)$/.exec(address);
  return match?.[1] || undefined;
}

/** 把监听 host 转成可访问的 URL host：IPv6 加方括号，通配监听回退回环。 */
function formatUrlHost(host: string | undefined): string {
  const value = host?.trim();
  if (!value) return "127.0.0.1";
  if (value === "0.0.0.0" || value === "::") return "127.0.0.1";
  return value.includes(":") ? `[${value}]` : value;
}

function inferAddressFromCapnpFile(
  capnpPath: string,
): { host?: string; port?: number } | undefined {
  try {
    // 去掉 `#` 注释行后再匹配，避免把配置里的注释示例地址当成真实监听地址。
    const content = readFileSync(capnpPath, "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    const match = /\baddress\s*=\s*"([^"]+)"/.exec(content);
    if (!match?.[1]) return undefined;
    return {
      host: extractHost(match[1]),
      port: inferPort(match[1]),
    };
  } catch {
    return undefined;
  }
}

function allocateFreePort(host: string): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPort);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      server.close((err) => {
        if (err) rejectPort(err);
        else if (port > 0) resolvePort(port);
        else rejectPort(new Error("无法分配可用监听端口"));
      });
    });
  });
}

function formatProcessError(error: Error, binaryPath: string): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") {
    return `workerd 未安装或路径不存在（${binaryPath}）：${error.message}`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `workerd 无执行权限（${binaryPath}，${code}）：${error.message}`;
  }
  return `workerd 进程错误（${binaryPath}）：${error.message}`;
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

function waitTcpListen(
  host: string,
  port: number,
  proc: ChildProcess,
  timeoutMs: number,
  stderrLines: string[],
  binaryPath: string,
): Promise<void> {
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let activeSocket: ReturnType<typeof connect> | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (probeTimer) clearTimeout(probeTimer);
      activeSocket?.destroy();
      proc.off("exit", onExit);
      proc.off("error", onError);
      if (err) rejectReady(err);
      else resolveReady();
    };

    const deadline = setTimeout(() => {
      finish(
        new Error(
          `workerd 启动超时（${timeoutMs}ms）${stderrLines.length ? `：\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    }, timeoutMs);

    const onExit = (code: number | null) => {
      finish(
        new Error(
          `workerd 启动失败（退出码 ${code ?? "unknown"}）${stderrLines.length ? `：\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    };
    const onError = (error: Error) => {
      finish(new Error(formatProcessError(error, binaryPath)));
    };

    const probe = () => {
      if (settled) return;
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const socket = connect({ host: connectHost, port });
      activeSocket = socket;
      socket.once("connect", () => {
        socket.destroy();
        // TCP 连接成功并不能证明就是本次拉起的 workerd：同机其它进程可能
        // 恰好在 spawn 与 bind 之间抢占了固定端口，而绑定失败会让 workerd
        // 很快退出。因此连接成功后再观察一小段宽限期，确认子进程仍然
        // 存活才判定就绪，尽量排除连到其它进程的情况。
        probeTimer = setTimeout(() => {
          if (settled) return;
          if (proc.exitCode === null && proc.signalCode === null) {
            finish();
          } else {
            probeTimer = setTimeout(probe, 50);
          }
        }, 200);
      });
      socket.once("error", () => {
        socket.destroy();
        if (!settled) {
          probeTimer = setTimeout(probe, 50);
        }
      });
    };

    proc.once("exit", onExit);
    proc.once("error", onError);
    probe();
  });
}

async function killProc(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  // spawn 失败（如二进制无执行权限）时没有真实子进程，kill 会直接抛错；
  // 此时无需终止也无需等待，直接返回。
  if (proc.pid === undefined) return;
  if (!proc.killed) {
    try {
      proc.kill("SIGTERM");
    } catch {
      return;
    }
  }
  const exited = new Promise<void>((resolveExit) => {
    proc.once("exit", () => resolveExit());
  });
  const timedOut = (): Promise<false> =>
    new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(false), 3000));

  if (await Promise.race([exited.then(() => true), timedOut()])) return;
  try {
    proc.kill("SIGKILL");
  } catch {
    return; // 进程已退出，无需处理。
  }
  // SIGKILL 之后必须确认真实退出才允许调用方启动替代实例——否则旧进程
  // 可能还占着端口 / 数据目录锁。无法确认时抛错而不是假报成功。
  if (!(await Promise.race([exited.then(() => true), timedOut()]))) {
    throw new Error(
      `workerd（pid=${proc.pid}）在 SIGTERM + SIGKILL 后仍未退出，无法确认端口已释放`,
    );
  }
}
