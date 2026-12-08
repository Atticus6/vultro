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
 * workerd process startup and binary resolution
 * ============================================================================
 */

/** Options for starting `workerd`. */
export interface StartWorkerdOptions {
  /** Path where `workerd.capnp` is written. */
  capnpPath: string;
  /** Cap'n Proto config options; when provided they are rendered and written to `capnpPath`. */
  capnp?: WorkerdCapnpOptions;
  /** Optional custom `workerd` binary path (defaults to `VULTRO_WORKERD_BIN` or the bundled `workerd`). */
  binaryPath?: string;
  /** Child process working directory; defaults to the directory of the `.capnp` file. */
  cwd?: string;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Startup timeout in milliseconds; defaults to 15000. */
  startupTimeoutMs?: number;
  /** Log callback (silent by default to keep test output clean). */
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

/** Handle of a running `workerd` instance. */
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
 * Resolves the `workerd` executable path.
 *
 * Order: explicit `binaryPath` → `VULTRO_WORKERD_BIN` → the `workerd` npm package →
 * `PATH`.
 */
export function resolveWorkerdBinary(binaryPath?: string, cwd = process.cwd()): string {
  const baseDir = resolve(cwd);
  if (binaryPath) {
    const resolved = resolve(baseDir, binaryPath);
    if (!existsSync(resolved)) {
      throw new Error(`The specified workerd binary does not exist: ${resolved}`);
    }
    return resolved;
  }

  const envBin = process.env.VULTRO_WORKERD_BIN?.trim();
  if (envBin) {
    const resolved = resolve(baseDir, envBin);
    if (!existsSync(resolved)) {
      throw new Error(
        `The file VULTRO_WORKERD_BIN points to does not exist: ${resolved}`,
      );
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
      // Fall back further when the current scope has nothing.
    }
  }

  const exe = process.platform === "win32" ? "workerd.exe" : "workerd";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    // PATH may contain relative directories (such as `./bin`); they must be resolved to an
    // absolute path first, otherwise the same relative path breaks when the child process
    // starts from a different cwd.
    const candidate = resolve(dir, exe);
    // A candidate must be an executable regular file: a subdirectory named `workerd` or a
    // file without execute permission is skipped and the next PATH entry is tried.
    // (Windows has no X_OK semantics; accessSync's X_OK degrades to an existence check.)
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }

  throw new Error(
    "No workerd executable found; make sure the workerd dependency is installed or set VULTRO_WORKERD_BIN.",
  );
}

/**
 * Starts `workerd serve` and returns a handle once the real listen port is known through
 * `--control-fd=3`.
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
          "This platform does not support --control-fd; when using an existing workerd.capnp, configure an explicit non-zero listen port or pass the config through the capnp option.",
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
  // Always attach a persistent error listener so a Windows startup failure or a runtime
  // signal error never becomes an uncaught exception.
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
      // Keep the original startup error when cleanup fails.
    }
    throw error;
  }

  // The listen host comes from the capnp config (in control-fd mode the port is reported
  // by workerd while the host stays in the config); without capnp options (an external
  // config file) it falls back to the loopback address.
  const listenHost =
    (effectiveCapnp ? extractHost(effectiveCapnp.listenAddress) : undefined) ??
    explicitHost;

  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  // Process-exit safety hook: Vite's signal handling may call process.exit() before the
  // async stop() completes, so a synchronous SIGKILL guarantees no orphaned workerd keeps
  // the port / data-directory lock. It is removed as soon as the child exits normally so
  // the hook never lingers.
  const exitHook = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Not spawned successfully or already exited: nothing to do.
    }
  };
  process.once("exit", exitHook);
  proc.once("exit", () => process.off("exit", exitHook));
  return {
    port,
    // The URL must point at the real listen address: built from the capnp listen host,
    // with IPv6 hosts bracket-wrapped and wildcard listeners (0.0.0.0 / ::) falling back to
    // the loopback address.
    url: `http://${formatUrlHost(listenHost)}:${port}`,
    pid: proc.pid ?? 0,
    capnpPath,
    binaryPath,
    exited,
    async stop() {
      // Concurrent calls must await the same shutdown promise: if a second caller returned
      // as soon as it saw `stopped`, it could start a replacement instance while the old
      // process still holds the port.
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

/** Turns the listen host into a reachable URL host: IPv6 is bracketed and wildcard listeners fall back to loopback. */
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
    // Strip `#` comment lines before matching so a commented example address in the config
    // is never mistaken for the real listen address.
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
        else rejectPort(new Error("Could not allocate a free listen port"));
      });
    });
  });
}

function formatProcessError(error: Error, binaryPath: string): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") {
    return `workerd is not installed or the path does not exist (${binaryPath}): ${error.message}`;
  }
  if (code === "EACCES" || code === "EPERM") {
    return `workerd is not executable (${binaryPath}, ${code}): ${error.message}`;
  }
  return `workerd process error (${binaryPath}): ${error.message}`;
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
          `workerd startup timed out (${timeoutMs}ms)${stderrLines.length ? `:\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    }, timeoutMs);

    const onExit = (code: number | null) => {
      finish(
        new Error(
          `workerd exited unexpectedly (exit code ${code ?? "unknown"})${stderrLines.length ? `:\n${stderrLines.join("\n")}` : ""}`,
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
            // Ignore non-JSON lines.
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
          `workerd startup timed out (${timeoutMs}ms)${stderrLines.length ? `:\n${stderrLines.join("\n")}` : ""}`,
        ),
      );
    }, timeoutMs);

    const onExit = (code: number | null) => {
      finish(
        new Error(
          `workerd failed to start (exit code ${code ?? "unknown"})${stderrLines.length ? `:\n${stderrLines.join("\n")}` : ""}`,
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
        // A successful TCP connection does not prove it is the workerd started here:
        // another process on the same machine may grab a fixed port between spawn and bind,
        // and a failed bind makes workerd exit quickly. So after connecting, wait out a
        // short grace period and only report ready once the child is still alive, ruling out
        // connecting to some other process as far as possible.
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
  // When spawn failed (for example a binary without execute permission) there is no real
  // child process and kill throws; nothing to terminate or wait for, so return.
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
    return; // The process already exited; nothing to do.
  }
  // After SIGKILL the real exit must be confirmed before a replacement instance may be
  // started — otherwise the old process may still hold the port / data directory lock.
  // When that cannot be confirmed, throw instead of reporting success.
  if (!(await Promise.race([exited.then(() => true), timedOut()]))) {
    throw new Error(
      `workerd (pid=${proc.pid}) did not exit after SIGTERM + SIGKILL, so the port cannot be confirmed released`,
    );
  }
}
