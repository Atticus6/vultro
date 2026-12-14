/**
 * ============================================================================
 * workerd 后端 dev 插件（单端口）
 * ============================================================================
 *
 * 参考 @cloudflare/vite-plugin 的做法：Worker 不单独对外占端口，而是由 Vite
 * dev server 的中间件把匹配路径的请求转发给 workerd：
 * - workerd 以子进程运行，只用系统分配的回环端口，浏览器看不到；
 * - 前端和接口都在 Vite 的同一个端口上，不用配 CORS 或额外代理；
 * - backend/ 变更时重新打包并重启 workerd，转发自动指向新端口；
 * - 不用 Miniflare，也不用 @cloudflare/vite-plugin，配置是标准 capnp 文件。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import { connect as netConnect } from "node:net";
import { dirname, relative, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";

import { build } from "rolldown";
import type { Plugin, ViteDevServer } from "vite";

/** `workerdBackend()` 的选项；除入口外都有默认值。 */
export interface WorkerdBackendOptions {
  /** Worker 入口，相对项目根；默认 `backend/index.ts`。 */
  entry?: string;
  /** 打包产物，相对项目根；默认 `.workerd/backend.js`。 */
  outfile?: string;
  /** 生成的 capnp 配置，相对项目根；默认 `.workerd/workerd.capnp`。 */
  configFile?: string;
  /** Workers compatibility date；默认与当前 workerd 版本匹配。 */
  compatibilityDate?: string;
  /** compatibility flags，例如 `nodejs_compat`。 */
  compatibilityFlags?: string[];
  /**
   * 注入到 Worker `env` 的绑定：
   * - `string` 生成为 capnp 的 `text` 绑定；
   * - 其他值序列化成 JSON，生成为 `json` 绑定（在 Worker 里是可解析的字符串）。
   */
  bindings?: Record<string, unknown>;
  /**
   * 交给 Worker 处理的路径前缀，其余请求仍由 Vite / SPA 处理。
   * 默认 `["/_vultro", "/api", "/_storage", "/health"]`；传 `["/"]` 表示全部。
   */
  paths?: string[];
}

/** 默认由后端处理的路径：Convex 兼容前缀、HTTP API、对象存储与健康检查。 */
const DEFAULT_PATHS = ["/_vultro", "/api", "/_storage", "/health"];

/**
 * 启动 workerd 后端 dev 插件。
 *
 * 打包或启动失败只打印错误，不影响 Vite dev server；`backend/` 里改好保存后
 * 自动重建并重启。重启窗口内的请求返回 503，不会误落到 SPA 的 index.html 上。
 */
export function workerdBackend(options: WorkerdBackendOptions = {}): Plugin {
  const workerd = loadWorkerd();
  /** 归一化后的路径前缀，例如 `"/api"`；`["/"]` 表示全部路径。 */
  const paths = normalizePaths(options.paths ?? DEFAULT_PATHS);

  let server: ViteDevServer | undefined;
  /** 当前 workerd 进程与它随机分配的回环地址。 */
  let worker: ChildProcess | undefined;
  let upstream: URL | undefined;
  let entry = "";
  let outfile = "";
  let configFile = "";
  let stopWatch: (() => void) | undefined;
  let stopUpgrade: (() => void) | undefined;
  /** 连续保存时合并成一次重建。 */
  let pending: ReturnType<typeof setTimeout> | undefined;
  /** 重建 / 重启串行执行，避免两个 workerd 抢端口。 */
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;

  /** 入口、产物与配置路径按项目根解析。 */
  function resolvePaths(root: string): void {
    entry = resolve(root, options.entry ?? "backend/index.ts");
    outfile = resolve(root, options.outfile ?? ".workerd/backend.js");
    configFile = resolve(root, options.configFile ?? ".workerd/workerd.capnp");
  }

  /** 用 rolldown 打成单文件 ESM：workerd 不认 TS，也不做裸模块解析。 */
  async function bundle(): Promise<void> {
    await mkdir(dirname(outfile), { recursive: true });
    await build({
      cwd: dirname(entry),
      input: entry,
      // 运行时内置模块交给 workerd，不打进产物。
      external: [/^node:/, /^cloudflare:/, /^workerd:/],
      resolve: {
        extensions: [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".json"],
      },
      output: {
        file: outfile,
        format: "esm",
        sourcemap: true,
        codeSplitting: false,
        minify: false,
      },
    });
  }

  /** 生成 capnp 配置：单个 service + 单个回环 socket（端口 0 由系统分配）。 */
  async function writeConfig(): Promise<void> {
    const flags = options.compatibilityFlags ?? [];
    const bindings = Object.entries(options.bindings ?? {}).map(([name, value]) =>
      typeof value === "string"
        ? `    ( name = ${capnpString(name)}, text = ${capnpString(value)} ),`
        : `    ( name = ${capnpString(name)}, json = ${capnpString(JSON.stringify(value))} ),`,
    );
    const moduleName = relative(dirname(configFile), outfile);

    const lines = [
      "# 由 vite-plugin-workerd 生成的配置，改完会被覆盖，请不要手改。",
      "# socket 端口为 0：由系统分配随机回环端口，只给 Vite 内部转发用。",
      'using Workerd = import "/workerd/workerd.capnp";',
      "",
      "const config :Workerd.Config = (",
      "  services = [",
      '    ( name = "main", worker = .worker ),',
      "  ],",
      "  sockets = [",
      '    ( name = "http", address = "127.0.0.1:0", service = "main" ),',
      "  ],",
      ");",
      "",
      "const worker :Workerd.Worker = (",
      "  modules = [",
      `    ( name = ${capnpString(moduleName)}, esModule = embed ${capnpString(moduleName)} ),`,
      "  ],",
      `  compatibilityDate = ${capnpString(
        options.compatibilityDate ?? workerd.compatibilityDate,
      )},`,
      ...(flags.length > 0
        ? [`  compatibilityFlags = [${flags.map(capnpString).join(", ")}],`]
        : []),
      ...(bindings.length > 0 ? ["  bindings = [", ...bindings, "  ],"] : []),
      ");",
      "",
    ];

    await mkdir(dirname(configFile), { recursive: true });
    await writeFile(configFile, lines.join("\n"), "utf8");
  }

  /** 拉起 workerd，等它打印出实际监听地址。 */
  async function startWorker(): Promise<URL> {
    const child = spawn(workerd.binary, ["serve", configFile], {
      cwd: dirname(configFile),
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    forwardLogs(child, server!.config.logger);

    const url = await waitForListening(child);
    if (!url) {
      // 起不来就清掉并等它退出，否则随机端口可能还被占着，下一次重启失败。
      await terminate(child);
      throw new Error("workerd 没有开始监听（检查 .workerd/workerd.capnp）");
    }

    worker = child;
    upstream = url;
    return url;
  }

  /** 停掉当前 workerd，并等它真正退出。 */
  async function stopWorker(): Promise<void> {
    const child = worker;
    worker = undefined;
    upstream = undefined;
    if (child) await terminate(child);
  }

  /** 重新打包并重启 workerd；失败时保留上一次的脚本继续服务。 */
  function restart(reason: string): Promise<void> {
    queue = queue.then(async () => {
      if (disposed) return;
      const logger = server!.config.logger;
      try {
        await bundle();
        await writeConfig();
        await stopWorker();
        await startWorker();
        logger.info(`[workerd] ${reason}，已重新加载`, { timestamp: true });
      } catch (error) {
        logger.error(
          `[workerd] ${reason}失败，继续运行上一次的脚本：${describe(error)}`,
          { timestamp: true },
        );
      }
    });
    return queue;
  }

  /** 首次启动。 */
  function start(): Promise<void> {
    queue = queue.then(async () => {
      if (disposed) return;
      const logger = server!.config.logger;
      try {
        await bundle();
        await writeConfig();
        await startWorker();
        logger.info(`  ➜  Worker:  ${paths.join(", ")}（同 Vite 端口转发）`, {
          timestamp: false,
        });
      } catch (error) {
        logger.error(`[workerd] 启动失败：${describe(error)}`, { timestamp: true });
        logger.error(
          `[workerd] 入口 ${relative(server!.config.root, entry)}，配置 ${relative(
            server!.config.root,
            configFile,
          )}`,
        );
      }
    });
    return queue;
  }

  /** 路径是否交给 Worker：前缀命中 `/api` 或 `/api/...`；`/` 表示全部。 */
  function matchesWorker(pathname: string): boolean {
    return paths.some((prefix) =>
      prefix === "/" ? true : pathname === prefix || pathname.startsWith(`${prefix}/`),
    );
  }

  /**
   * HTTP 转发：把请求原样交给 workerd，再把响应写回。
   *
   * 直接挂 `server.middlewares`（早于 Vite 内部中间件），所以 `/api` 不会被
   * SPA 的 history fallback 吃掉；不匹配的路径 `next()` 交回 Vite。
   */
  function proxyHttp(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    if (!matchesWorker(pathnameOf(req))) {
      next();
      return;
    }
    if (!upstream) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "workerd 尚未就绪，请稍后重试" }));
      return;
    }

    const headers = { ...req.headers };
    // 逐跳头由 Node 自己管，透传会让两边对连接状态的理解不一致。
    delete headers.connection;
    delete headers["keep-alive"];
    delete headers["proxy-connection"];
    delete headers["transfer-encoding"];
    delete headers.upgrade;
    headers["x-forwarded-host"] = req.headers.host ?? "";
    headers["x-forwarded-proto"] = "http";

    const outbound = httpRequest(
      {
        host: upstream.hostname,
        port: Number(upstream.port),
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        const responseHeaders = { ...upstreamRes.headers };
        delete responseHeaders.connection;
        delete responseHeaders["keep-alive"];
        delete responseHeaders["transfer-encoding"];
        res.writeHead(
          upstreamRes.statusCode ?? 502,
          upstreamRes.statusMessage,
          responseHeaders,
        );
        upstreamRes.pipe(res);
      },
    );
    outbound.on("error", (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      server?.config.logger.error(`[workerd] 转发失败：${describe(error)}`, {
        timestamp: true,
      });
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "workerd 转发失败" }));
    });
    req.pipe(outbound);
  }

  /**
   * WebSocket 转发：在 Vite 的 httpServer 上拦 upgrade，把 TCP 直接接到 workerd。
   *
   * 只处理命中前缀的路径，Vite 自己的 HMR WebSocket（`/`）不受影响。
   */
  function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!matchesWorker(pathnameOf(req)) || !upstream) {
      // 不匹配就放行，交给 Vite 自己的 upgrade 监听（HMR WebSocket）。
      return;
    }

    const target = netConnect({
      host: upstream.hostname,
      port: Number(upstream.port),
    });
    target.on("error", () => socket.destroy());
    socket.on("error", () => target.destroy());

    target.on("connect", () => {
      // 手动重放握手：net 不解析 HTTP，保留原始头（含 Sec-WebSocket-*）。
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`);
      }
      target.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
  }

  /** 监听 backend 目录：改动 / 新增 / 删除都触发重启。 */
  function watch(dir: string): void {
    const vite = server!;
    vite.watcher.add(dir);
    const onChange = (file: string) => {
      // 只有 backend 目录下的脚本参与打包；产物在 .workerd/ 下，不会自触发。
      if (!file.startsWith(dir + sep)) return;
      if (!/\.(?:[cm]?[jt]sx?|json)$/.test(file)) return;
      clearTimeout(pending);
      pending = setTimeout(() => void restart("后端文件变更"), 60);
    };
    vite.watcher.on("change", onChange);
    vite.watcher.on("add", onChange);
    vite.watcher.on("unlink", onChange);
    stopWatch = () => {
      vite.watcher.off("change", onChange);
      vite.watcher.off("add", onChange);
      vite.watcher.off("unlink", onChange);
    };
  }

  /** 收尾：解绑 watcher / upgrade、停掉 workerd；重复调用安全。 */
  async function dispose(): Promise<void> {
    disposed = true;
    clearTimeout(pending);
    stopWatch?.();
    stopWatch = undefined;
    stopUpgrade?.();
    stopUpgrade = undefined;
    await queue.catch(() => undefined);
    await stopWorker();
  }

  return {
    name: "vultro-workerd-backend",
    // 只在 dev 运行；生产构建由 CLI / Cloudflare 管线负责。
    apply: "serve",

    configureServer(vite) {
      server = vite;
      resolvePaths(vite.config.root);

      // 直接挂中间件：configureServer 里注册的排在 Vite 内部中间件之前，
      // 这样接口路径不会先被 SPA fallback 吞掉。
      vite.middlewares.use(proxyHttp);
      const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
        proxyUpgrade(req, socket, head);
      vite.httpServer?.on("upgrade", onUpgrade);
      stopUpgrade = () => vite.httpServer?.off("upgrade", onUpgrade);

      watch(dirname(entry));
      void start();
      vite.httpServer?.once("close", () => void dispose());
    },

    async closeBundle() {
      await dispose();
    },
  };
}

/** 取请求路径（去掉 query），用于前缀匹配。 */
function pathnameOf(req: IncomingMessage): string {
  if (!req.url) return "/";
  const queryIndex = req.url.indexOf("?");
  return queryIndex === -1 ? req.url : req.url.slice(0, queryIndex);
}

/** 归一化路径前缀：补前导 `/`、去掉尾随 `/`、去重。 */
function normalizePaths(paths: string[]): string[] {
  const normalized = paths.map((path) => {
    const withSlash = path.startsWith("/") ? path : `/${path}`;
    return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : "/";
  });
  return [...new Set(normalized)];
}

/** 结束 workerd：先 SIGTERM，2 秒内没退出再 SIGKILL，直到进程真正退出。 */
async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

/** workerd 进程日志按行加前缀转发到 Vite logger。 */
function forwardLogs(
  child: ChildProcess,
  logger: ViteDevServer["config"]["logger"],
): void {
  const pipe = (stream: NodeJS.ReadableStream | null, level: "info" | "error") => {
    if (!stream) return;
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        logger[level](line.replace(/\s+$/, ""), { timestamp: true });
      }
    });
  };
  pipe(child.stdout, "info");
  pipe(child.stderr, "error");
  child.on("error", (error) => logger.error(`[workerd] 进程错误：${describe(error)}`));
  child.on("exit", (code, signal) => {
    if (code === 0 || signal === "SIGTERM") return;
    logger.error(`[workerd] 进程退出：code=${code} signal=${signal}`, {
      timestamp: true,
    });
  });
}

/**
 * 等 workerd 打印 `Listening on http://127.0.0.1:<port>`。
 *
 * 端口写 0 由系统分配，只能从这行日志拿到实际端口；进程提前退出、spawn 失败
 * 或超时都返回 undefined。
 */
function waitForListening(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<URL | undefined> {
  return new Promise<URL | undefined>((resolveUrl) => {
    /** 只结算一次：成功、退出、超时取最先发生的。 */
    let settled = false;
    const finish = (url: URL | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onOutput);
      child.stderr?.off("data", onOutput);
      child.off("exit", onExit);
      child.off("error", onError);
      resolveUrl(url);
    };

    const onOutput = (chunk: Buffer | string) => {
      const match = /Listening on (http:\/\/\S+)/.exec(String(chunk));
      if (match) finish(new URL(match[1]));
    };
    const onExit = () => finish(undefined);
    const onError = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), timeoutMs);

    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/** 把字符串写成 capnp 文本格式字面量（只转义必要字符）。 */
function capnpString(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

/** 取错误信息；spawn 抛的多是自己拼的字符串或 Error。 */
function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** workerd 包的元信息：二进制路径与该版本对应的 compatibility date。 */
interface WorkerdManifest {
  /** 当前平台的 workerd 二进制绝对路径。 */
  binary: string;
  /** 与该二进制匹配的默认 compatibility date。 */
  compatibilityDate: string;
}

/**
 * 解析 workerd 包。
 *
 * 用 `createRequire` 而不是 ESM 导入：Vite 打包配置文件时 CJS interop 会把默认
 * 导出包成 `{ default, version, compatibilityDate }`，而 Bun 直接 import 时又是
 * 字符串。这里统一把两种形状收敛成字符串路径。
 */
function loadWorkerd(): WorkerdManifest {
  const require = createRequire(import.meta.url);
  const loaded: unknown = require("workerd");
  const record =
    typeof loaded === "object" && loaded !== null
      ? (loaded as Record<string, unknown>)
      : {};

  let binary = loaded;
  for (let depth = 0; depth < 3 && typeof binary !== "string"; depth += 1) {
    binary = (binary as { default?: unknown } | null | undefined)?.default;
  }
  if (typeof binary !== "string") {
    throw new Error("无法解析 workerd 二进制路径，请确认已安装 workerd");
  }

  return {
    binary,
    compatibilityDate:
      typeof record.compatibilityDate === "string"
        ? record.compatibilityDate
        : "2026-01-01",
  };
}
