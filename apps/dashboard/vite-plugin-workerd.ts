/**
 * ============================================================================
 * workerd 后端插件（dev / build / preview 一体）
 * ============================================================================
 *
 * dev：
 * - rolldown 打包 `backend/index.ts`，workerd 子进程跑在系统分配的回环端口；
 * - 请求由 Vite 中间件在**同一个端口**转发（HTTP 与 WebSocket upgrade）；
 * - backend/ 变更自动重建重启，Vite HMR 不受影响。
 *
 * build：
 * - Vite 静态资源输出到 `dist/client`；
 * - Worker 打成 `dist/index.js`。
 *
 * preview：
 * - 用 workerd 直接跑构建好的 `dist/index.js`，静态资源由 Vite preview 提供；
 * - 同样只占 Vite preview 一个端口，接口路径转发给 workerd。
 *
 * 全程不用 Miniflare，也不用 @cloudflare/vite-plugin。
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
import { basename, dirname, relative, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";

import { build as rolldownBuild } from "rolldown";
import { build as viteBuild } from "vite";
import type { Connect, Plugin, ResolvedConfig, ViteDevServer } from "vite";

/** `workerdBackend()` 的选项；除入口外都有默认值。 */
export interface WorkerdBackendOptions {
  /** Worker 入口，相对项目根；默认 `backend/index.ts`。 */
  entry?: string;
  /** dev 时的打包产物，相对项目根；默认 `.workerd/backend.js`。 */
  devOutfile?: string;
  /** dev 时生成的 capnp 配置，相对项目根；默认 `.workerd/workerd.capnp`。 */
  devConfigFile?: string;
  /** 构建产物根目录，相对项目根；默认 `dist`。 */
  outDir?: string;
  /** 构建后静态资源子目录，相对 `outDir`；默认 `client`。 */
  clientDir?: string;
  /**
   * 构建产物里 `server/workerd.capnp` 的监听地址；默认 `127.0.0.1:8787`。
   * 想对外提供服务时改成 `"*:8787"` 之类。
   */
  serveAddress?: string;
  /** Workers compatibility date；默认与当前 workerd 版本匹配。 */
  compatibilityDate?: string;
  /** compatibility flags，例如 `nodejs_compat`。 */
  compatibilityFlags?: string[];
  /**
   * 注入到 Worker `env` 的绑定（只影响 dev / preview 起 workerd 的配置）：
   * - `string` 生成为 capnp 的 `text` 绑定；
   * - 其他值序列化成 JSON，生成为 `json` 绑定。
   */
  bindings?: Record<string, unknown>;
  /**
   * 交给 Worker 处理的路径前缀，其余请求仍由 Vite / 静态资源处理。
   * 默认 `["/_vultro", "/api", "/_storage", "/health"]`；传 `["/"]` 表示全部。
   */
  paths?: string[];
  /**
   * KV 命名空间：binding → namespace id，默认 `{ COUNTER: "counter" }`。
   * 由 workerd 自带的 `/workerd/kv.js` 提供，数据落在 `data/`；传 `{}` 表示不启用。
   */
  kvNamespaces?: Record<string, string>;
  /** KV 数据目录，相对项目根；默认 `data`（kv → data/kv，blobs → data/blobs）。 */
  kvDataDir?: string;
}

/** 默认由后端处理的路径：Convex 兼容前缀、HTTP API、对象存储与健康检查。 */
const DEFAULT_PATHS = ["/_vultro", "/api", "/_storage", "/health"];

/**
 * httpServer 在 dev（http.Server）与 preview（可能是 Http2SecureServer）下类型不同，
 * 这里只声明用到的两个事件，交给 attach 里统一收窄。
 */
interface UpgradeHost {
  on(
    event: "upgrade",
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
  off(
    event: "upgrade",
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
  once(event: "close", listener: () => void): unknown;
}

/** dev server 与 preview server 共用的最小接口。 */
interface ServeTarget {
  config: ResolvedConfig;
  middlewares: Connect.Server;
  httpServer?: unknown;
}

/**
 * 启动 workerd 后端插件。
 *
 * dev 启动失败只打印错误，不影响 Vite dev server；build 失败则让构建失败，
 * 避免产出没有 Worker 的 `dist`；preview 找不到构建产物时会提示先 build。
 */
export function workerdBackend(options: WorkerdBackendOptions = {}): Plugin {
  const workerd = loadWorkerd();
  /** 归一化后的路径前缀，例如 `"/api"`；`["/"]` 表示全部路径。 */
  const paths = normalizePaths(options.paths ?? DEFAULT_PATHS);
  const outDirName = options.outDir ?? "dist";
  const clientDirName = options.clientDir ?? "client";
  /** KV 命名空间映射；空对象表示不启用。 */
  const kvNamespaces = options.kvNamespaces ?? { COUNTER: "counter" };
  const kvEnabled = Object.keys(kvNamespaces).length > 0;
  const kvDataDir = options.kvDataDir ?? "data";

  let target: ServeTarget | undefined;
  let dev: ViteDevServer | undefined;
  /** 当前 workerd 进程与它随机分配的回环地址。 */
  let worker: ChildProcess | undefined;
  let upstream: URL | undefined;
  let entry = "";
  let devOutfile = "";
  let devConfigFile = "";
  let stopWatch: (() => void) | undefined;
  let stopUpgrade: (() => void) | undefined;
  /** 连续保存时合并成一次重建。 */
  let pending: ReturnType<typeof setTimeout> | undefined;
  /** 重建 / 重启串行执行，避免两个 workerd 抢端口。 */
  let queue: Promise<void> = Promise.resolve();
  let disposed = false;
  /** dev 与 preview 都会在关闭时触发 closeBundle，保证只收尾一次。 */
  let closed = false;
  /** 生产产物只产一次（多 environment 构建时 closeBundle 会重复触发）。 */
  let produced = false;
  let resolved: ResolvedConfig | undefined;

  /** 入口、dev / preview 产物与配置路径按项目根解析。 */
  function resolvePaths(root: string): void {
    entry = resolve(root, options.entry ?? "backend/index.ts");
    devOutfile = resolve(root, options.devOutfile ?? ".workerd/backend.js");
    devConfigFile = resolve(root, options.devConfigFile ?? ".workerd/workerd.capnp");
  }

  /** 用 rolldown 打成单文件 ESM：workerd 不认 TS，也不做裸模块解析。 */
  async function bundle(targetFile: string, production: boolean): Promise<void> {
    await mkdir(dirname(targetFile), { recursive: true });
    await rolldownBuild({
      cwd: dirname(entry),
      input: entry,
      // 运行时内置模块交给 workerd，不打进产物。
      external: [/^node:/, /^cloudflare:/, /^workerd:/],
      transform: {
        define: {
          "process.env.NODE_ENV": JSON.stringify(
            production ? "production" : "development",
          ),
        },
      },
      resolve: {
        extensions: [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".json"],
      },
      output: {
        file: targetFile,
        format: "esm",
        sourcemap: !production,
        codeSplitting: false,
        minify: production,
      },
    });
  }

  /**
   * 生成 dev 用的 capnp：单个 service + 单个回环 socket（端口 0 由系统分配），
   * 静态资源仍由 Vite 自己提供。
   */
  /**
   * workerd 自带 KV 服务的 capnp 片段。
   *
   * 按 `/workerd/kv.js` 源码注释里的接口写：SQLite 支撑的 `KVNamespace` Durable
   * Object（`SHARD` 是它自己的命名空间绑定），大 value 走可写 disk 服务 `BLOBS`。
   * 目录由调用方确保存在（workerd 不会自动创建）。
   */
  function kvServiceLines(): string[] {
    if (!kvEnabled) return [];
    const compatibilityDate = options.compatibilityDate ?? workerd.compatibilityDate;
    return [
      `    ( name = "kv-state", disk = ( path = ${capnpString(`${kvDataDir}/kv`)}, writable = true ) ),`,
      `    ( name = "kv-blobs", disk = ( path = ${capnpString(`${kvDataDir}/blobs`)}, writable = true ) ),`,
      '    ( name = "kv", worker = (',
      '        modules = [ ( name = "kv.js", bundled = "/workerd/kv.js" ) ],',
      `        compatibilityDate = ${capnpString(compatibilityDate)},`,
      "        durableObjectNamespaces = [",
      '          ( className = "KVNamespace", uniqueKey = "vultro-kv", enableSql = true ),',
      "        ],",
      '        durableObjectStorage = ( localDisk = "kv-state" ),',
      "        bindings = [",
      '          ( name = "SHARD", durableObjectNamespace = "KVNamespace" ),',
      '          ( name = "BLOBS", service = "kv-blobs" ),',
      "        ],",
      "      ) ),",
    ];
  }

  /** 主 Worker 里的 KV 绑定；props 告诉 kv.js 用哪个 namespace id。 */
  function kvBindingLines(): string[] {
    if (!kvEnabled) return [];
    return Object.entries(kvNamespaces).map(
      ([name, namespace]) =>
        `    ( name = ${capnpString(name)}, kvNamespace = ( name = "kv", props = ( json = ${capnpString(
          JSON.stringify({ namespace }),
        )} ) ) ),`,
    );
  }

  /** workerd 要求 disk 目录已存在，启动 / 构建前创建。 */
  async function ensureKvDirs(root: string): Promise<void> {
    if (!kvEnabled) return;
    await mkdir(resolve(root, kvDataDir, "kv"), { recursive: true });
    await mkdir(resolve(root, kvDataDir, "blobs"), { recursive: true });
  }

  async function writeDevCapnp(file: string, script: string): Promise<void> {
    const flags = options.compatibilityFlags ?? [];
    const bindings = [
      ...Object.entries(options.bindings ?? {}).map(([name, value]) =>
        typeof value === "string"
          ? `    ( name = ${capnpString(name)}, text = ${capnpString(value)} ),`
          : `    ( name = ${capnpString(name)}, json = ${capnpString(JSON.stringify(value))} ),`,
      ),
      ...kvBindingLines(),
    ];
    // 模块名必须是 bundle 内的相对路径（不能有 `..`），embed 才是读文件用的路径。
    const moduleName = basename(script);
    const embedPath = relative(dirname(file), script);

    const lines = [
      "# 由 vite-plugin-workerd 生成的配置，改完会被覆盖，请不要手改。",
      "# dev 专用：socket 端口写 0，由系统分配回环端口，只给 Vite 内部转发。",
      'using Workerd = import "/workerd/workerd.capnp";',
      "",
      "const config :Workerd.Config = (",
      "  services = [",
      ...kvServiceLines(),
      '    ( name = "main", worker = .worker ),',
      "  ],",
      "  sockets = [",
      '    ( name = "http", address = "127.0.0.1:0", service = "main" ),',
      "  ],",
      ");",
      "",
      "const worker :Workerd.Worker = (",
      "  modules = [",
      `    ( name = ${capnpString(moduleName)}, esModule = embed ${capnpString(embedPath)} ),`,
      "  ],",
      `  compatibilityDate = ${capnpString(options.compatibilityDate ?? workerd.compatibilityDate)},`,
      ...(flags.length > 0
        ? [`  compatibilityFlags = [${flags.map(capnpString).join(", ")}],`]
        : []),
      ...(bindings.length > 0 ? ["  bindings = [", ...bindings, "  ],"] : []),
      ");",
      "",
    ];

    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, lines.join("\n"), "utf8");
  }

  /** 停掉当前 workerd，并等它真正退出。 */
  async function stopWorker(): Promise<void> {
    const child = worker;
    worker = undefined;
    upstream = undefined;
    if (child) await terminate(child);
  }

  /** 用指定脚本启动 workerd（dev）；先写配置，再等它打印实际监听地址。 */
  async function launch(script: string, file: string): Promise<URL> {
    await writeDevCapnp(file, script);
    await stopWorker();

    const root = target!.config.root;
    await ensureKvDirs(root);
    // KV 用的 bundled 模块 / DO 本地磁盘都是 workerd 的实验特性，需要 --experimental。
    const args = ["serve", file, ...(kvEnabled ? ["--experimental"] : [])];
    const child = spawn(workerd.binary, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    forwardLogs(child, target!.config.logger);

    const url = await waitForListening(child);
    if (!url) {
      // 起不来就清掉并等它退出，否则随机端口可能还被占着，下一次重启失败。
      await terminate(child);
      throw new Error(
        `workerd 没有开始监听（检查 ${relative(target!.config.root, file)}）`,
      );
    }

    worker = child;
    upstream = url;
    return url;
  }

  /** dev 首次启动。 */
  function startDev(): Promise<void> {
    queue = queue.then(async () => {
      if (disposed) return;
      const logger = target!.config.logger;
      try {
        await bundle(devOutfile, false);
        await launch(devOutfile, devConfigFile);
        logger.info(`  ➜  Worker:  ${paths.join(", ")}（同 Vite 端口转发）`, {
          timestamp: false,
        });
      } catch (error) {
        logger.error(`[workerd] 启动失败：${describe(error)}`, { timestamp: true });
        logger.error(
          `[workerd] 入口 ${relative(target!.config.root, entry)}，配置 ${relative(
            target!.config.root,
            devConfigFile,
          )}`,
        );
      }
    });
    return queue;
  }

  /** dev 热重启：重新打包后替换 workerd；失败保留上一次的脚本。 */
  function restartDev(reason: string): Promise<void> {
    queue = queue.then(async () => {
      if (disposed) return;
      const logger = target!.config.logger;
      try {
        await bundle(devOutfile, false);
        await launch(devOutfile, devConfigFile);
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

  /**
   * build：用 Vite 的 SSR 构建产出 Worker 单文件。
   *
   * 走 Vite 自己的构建管线（日志里能看到 server 构建阶段、转译统计与体积），
   * 同时复用 tsconfig paths 解析；`configFile: false` + 空插件列表避免递归加载本插件。
   */
  async function buildWorker(config: ResolvedConfig): Promise<void> {
    await viteBuild({
      root: config.root,
      configFile: false,
      logLevel: config.logLevel,
      clearScreen: false,
      mode: "production",
      plugins: [],
      resolve: { tsconfigPaths: true },
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      // 依赖全部打进产物：workerd 只认相对模块，不解析裸模块名。
      ssr: { noExternal: true },
      build: {
        ssr: entry,
        outDir: resolve(config.root, outDirName, "server"),
        emptyOutDir: false,
        copyPublicDir: false,
        minify: true,
        sourcemap: false,
        rollupOptions: {
          external: [/^node:/, /^cloudflare:/, /^workerd:/],
          output: {
            format: "esm",
            entryFileNames: "index.js",
            // 单文件产物：workerd 的 modules 配置按文件 embed。
            codeSplitting: false,
          },
        },
      },
    });

    // 产物自带一份可以直接跑的 workerd 配置：静态资源 + Worker 一起由 workerd 提供。
    await writeServerCapnp(config.root);
  }

  /**
   * 生成构建产物的 `dist/server/workerd.capnp`。
   *
   * 用 workerd 的 assets 服务把 `dist/client` 与 Worker 放在同一个端口上，
   * 行为对齐 Cloudflare：SPA 回退 + `run_worker_first` 命中接口路径。
   * 需要 `--experimental`（assets 服务目前仍是实验特性）。
   */
  async function writeServerCapnp(root: string): Promise<void> {
    const serverDir = resolve(root, outDirName, "server");
    const assetsConfig = JSON.stringify({
      not_found_handling: "single-page-application",
      run_worker_first: workerFirstRoutes(paths),
    });
    const compatibilityDate = options.compatibilityDate ?? workerd.compatibilityDate;
    const flags = options.compatibilityFlags ?? [];

    const lines = [
      "# 由 vite-plugin-workerd 生成的配置，改完会被覆盖，请不要手改。",
      "# 运行：workerd serve dist/server/workerd.capnp --experimental",
      "# assets 的 path 相对 workerd 的工作目录（项目根），请在项目根运行。",
      'using Workerd = import "/workerd/workerd.capnp";',
      "",
      "const config :Workerd.Config = (",
      "  services = [",
      ...kvServiceLines(),
      '    ( name = "assets",',
      "      assets = (",
      `        path = ${capnpString(`${outDirName}/${clientDirName}`)},`,
      `        config = ${capnpString(assetsConfig)},`,
      '        userWorker = "worker",',
      "      ) ),",
      '    ( name = "worker", worker = .worker ),',
      "  ],",
      "  sockets = [",
      `    ( name = "http", address = ${capnpString(options.serveAddress ?? "127.0.0.1:8787")}, service = "assets" ),`,
      "  ],",
      ");",
      "",
      "const worker :Workerd.Worker = (",
      "  modules = [",
      '    ( name = "index.js", esModule = embed "index.js" ),',
      "  ],",
      `  compatibilityDate = ${capnpString(compatibilityDate)},`,
      ...(flags.length > 0
        ? [`  compatibilityFlags = [${flags.map(capnpString).join(", ")}],`]
        : []),
      ...(kvEnabled ? ["  bindings = [", ...kvBindingLines(), "  ],"] : []),
      ");",
      "",
    ];

    await ensureKvDirs(root);
    await mkdir(serverDir, { recursive: true });
    await writeFile(resolve(serverDir, "workerd.capnp"), lines.join("\n"), "utf8");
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
   * 直接挂 `middlewares`（早于 Vite 内部中间件），所以 `/api` 不会被 SPA 的
   * history fallback 吃掉；不匹配的路径 `next()` 交回 Vite。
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
      target?.config.logger.error(`[workerd] 转发失败：${describe(error)}`, {
        timestamp: true,
      });
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "workerd 转发失败" }));
    });
    req.pipe(outbound);
  }

  /**
   * WebSocket 转发：在 httpServer 上拦 upgrade，把 TCP 直接接到 workerd。
   *
   * 只处理命中前缀的路径，Vite 自己的 HMR WebSocket（`/`）不受影响。
   */
  function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!matchesWorker(pathnameOf(req)) || !upstream) {
      // 不匹配就放行，交给 Vite 自己的 upgrade 监听（HMR WebSocket）。
      return;
    }

    const to = upstream;
    const remote = netConnect({ host: to.hostname, port: Number(to.port) });
    remote.on("error", () => socket.destroy());
    socket.on("error", () => remote.destroy());

    remote.on("connect", () => {
      // 手动重放握手：net 不解析 HTTP，保留原始头（含 Sec-WebSocket-*）。
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`);
      }
      remote.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    });
  }

  /** 把转发与 WebSocket 监听挂到 Vite dev / preview server 上。 */
  function attach(server: ServeTarget): void {
    target = server;
    // 直接挂中间件：注册早于 Vite 内部中间件，接口路径不会先被 SPA fallback 吞掉。
    server.middlewares.use(proxyHttp);
    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) =>
      proxyUpgrade(req, socket, head);
    const http = server.httpServer as UpgradeHost | null | undefined;
    http?.on("upgrade", onUpgrade);
    stopUpgrade = () => http?.off("upgrade", onUpgrade);
    http?.once("close", () => void dispose());
  }

  /** 监听 backend 目录：改动 / 新增 / 删除都触发重启。 */
  function watch(dir: string): void {
    const vite = dev!;
    vite.watcher.add(dir);
    const onChange = (file: string) => {
      // 只有 backend 目录下的脚本参与打包；产物在 .workerd/ 下，不会自触发。
      if (!file.startsWith(dir + sep)) return;
      if (!/\.(?:[cm]?[jt]sx?|json)$/.test(file)) return;
      clearTimeout(pending);
      pending = setTimeout(() => void restartDev("后端文件变更"), 60);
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
    if (closed) return;
    closed = true;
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

    /**
     * build / preview 时把静态资源目录设成 `dist/client`：`dist` 根留给 Worker。
     * 用户显式配置过 `build.outDir` 时不动它，避免覆盖自定义布局。
     */
    config(userConfig, env) {
      if (env.command !== "build") return;
      if (userConfig.build?.outDir !== undefined) return;
      return { build: { outDir: `${outDirName}/${clientDirName}` } };
    },

    configResolved(config) {
      resolved = config;
      resolvePaths(config.root);
    },

    configureServer(vite) {
      dev = vite;
      attach(vite);
      watch(dirname(entry));
      void startDev();
    },

    async closeBundle() {
      // dev / preview 下 closeBundle 表示 server 关闭；build 下用来产出 Worker。
      if (resolved?.command === "build") {
        if (produced) return;
        produced = true;
        await buildWorker(resolved);
        resolved.logger.info(
          `[workerd] 产物：${outDirName}/${clientDirName}/、${outDirName}/server/index.js、${outDirName}/server/workerd.capnp（preview：bun run preview = workerd serve）`,
        );
        return;
      }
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
function forwardLogs(child: ChildProcess, logger: ResolvedConfig["logger"]): void {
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

/** 生成需要优先交给 Worker 的路由：`/api`、`/api/*`…（与 Cloudflare assets 一致）。 */
function workerFirstRoutes(routes: string[]): string[] {
  const result = new Set<string>();
  for (const prefix of routes) {
    if (prefix === "/") {
      result.add("/*");
      continue;
    }
    result.add(prefix);
    result.add(`${prefix}/*`);
  }
  return [...result];
}
