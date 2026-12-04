/**
 * ============================================================================
 * workerd 极简 Cap'n Proto 配置生成
 * ============================================================================
 *
 * 绕开 `wrangler.json` 与 `@cloudflare/vite-plugin` 的整套重量级包装，
 * 直接为 Vultro Worker + Durable Objects（`VultroDO` / `VultroSyncDO`）
 * 生成 `workerd` 原生 `.capnp` 配置文件。
 */

/** Worker 模块定义（ESM 主文件或伴随的原生 `.wasm` 资产）。 */
export interface WorkerdModuleSpec {
  /** 模块引用名（相对输出目录，例如 `"worker.mjs"` 或 `"argon2-xxx.wasm"`）。 */
  name: string;
  /** 模块类型；`workerd` 禁止运行时动态编译 Wasm，`.wasm` 必须用 `"wasm"` 预编译嵌入。 */
  type: "esModule" | "wasm" | "text" | "json" | "data";
  /** 文件路径（生成 `embed "<path>"`）。 */
  embedPath: string;
}

/** 构造 Vultro `workerd.capnp` 的精简选项。 */
export interface WorkerdCapnpOptions {
  /** 部署名（用作 DO `uniqueKey` 前缀与 R2 桶标识），默认 `"vultro"`。 */
  name?: string;
  /** 打包后的模块清单（至少包含主入口 `worker.mjs`）。 */
  modules: WorkerdModuleSpec[];
  /** workerd compatibilityDate，默认 `"2026-11-29"`。 */
  compatibilityDate?: string;
  /** 额外 compatibilityFlags；`compatibilityDate < "2026-08-04"` 时默认包含 `"nodejs_compat"`。 */
  compatibilityFlags?: string[];
  /** HTTP 监听地址，默认 `"127.0.0.1:0"`（由 `--control-fd` 分配随机可用端口）。 */
  listenAddress?: string;
  /** DO SQLite 本地磁盘目录；省略或传 `"inMemory"` 时仅存内存。 */
  doStorageDir?: string | "inMemory";
  /**
   * 启用本地 R2（`workerd` 内置 `ClusterBucket` + `/workerd/r2.js`）。
   * 传字符串表示本地磁盘目录；传 `false` 关闭（文件字节仅存 DO SQLite）。
   */
  r2Dir?: string | false;
  /** 静态资源目录（生产构建由 `workerd` 内置 `AssetsService` 直接托管 SPA）。 */
  assets?: {
    dir: string;
    runWorkerFirst?: string[];
  };
  /** 注入给 Worker `env` 的文本环境变量（如 `VULTRO_TRUST_LOCALHOST`）。 */
  vars?: Record<string, string>;
  /** 从宿主环境变量透传给 Worker `env` 的变量名（如 `VULTRO_ADMIN_TOKEN`）。 */
  fromEnvironment?: string[];
}

/** Cap'n Proto 双引号字符串转义。 */
export function escapeCapnpText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function capnpStr(value: string): string {
  return `"${escapeCapnpText(value)}"`;
}

/**
 * 渲染极简 `workerd.capnp` 配置文本。
 */
export function renderWorkerdCapnp(options: WorkerdCapnpOptions): string {
  if (options.modules.length === 0) {
    throw new Error("renderWorkerdCapnp 至少需要一个 Worker 模块。");
  }
  const firstModule = options.modules[0];
  if (!firstModule) {
    throw new Error("renderWorkerdCapnp 至少需要一个 Worker 模块。");
  }
  // workerd 把 modules 的**第一个**模块当作 Worker 入口执行（不是第一个
  // ES 模块），因此调用方必须把入口放在清单首位；bundler 的正常输出
  // （orderedChunks）就满足这一约定。放错时直接报错，避免运行期排查。
  if (firstModule.type !== "esModule") {
    throw new Error(
      "renderWorkerdCapnp 要求 modules[0] 必须是 Worker 入口（esModule 类型）。",
    );
  }

  const name = options.name ?? "vultro";
  const compatDate = options.compatibilityDate ?? "2026-11-29";
  // workerd >= 2026-08-04 已默认内置 nodejs_compat，显式传 nodejs_compat(_v2) 会报错。
  const builtinNodejsCompat = compatDate >= "2026-08-04";
  const userFlags = (options.compatibilityFlags ?? []).filter(
    (flag) =>
      !builtinNodejsCompat || (flag !== "nodejs_compat" && flag !== "nodejs_compat_v2"),
  );
  const compatFlags = [...(builtinNodejsCompat ? [] : ["nodejs_compat"]), ...userFlags];
  const uniqueCompatFlags = [...new Set(compatFlags)];
  const listenAddress = options.listenAddress ?? "127.0.0.1:0";
  const useMemoryDo = !options.doStorageDir || options.doStorageDir === "inMemory";
  const useR2 = typeof options.r2Dir === "string" && options.r2Dir.length > 0;

  const reservedBindings = new Set(["VULTRO_DO", "VULTRO_SYNC_DO"]);
  if (useR2) reservedBindings.add("VULTRO_R2");

  const bindings: string[] = [
    `(name = "VULTRO_DO", durableObjectNamespace = "VultroDO")`,
    `(name = "VULTRO_SYNC_DO", durableObjectNamespace = "VultroSyncDO")`,
  ];
  if (useR2) {
    bindings.push(
      `(name = "VULTRO_R2", r2Bucket = (name = "r2-worker", props = (json = ${capnpStr(JSON.stringify({ bucket: `${name}-blobs` }))})))`,
    );
  }
  for (const [key, value] of Object.entries(options.vars ?? {})) {
    if (reservedBindings.has(key)) {
      throw new Error(`vars 不能使用保留绑定名 "${key}"。`);
    }
    bindings.push(`(name = ${capnpStr(key)}, text = ${capnpStr(value)})`);
  }
  for (const envVar of options.fromEnvironment ?? []) {
    if (reservedBindings.has(envVar)) {
      throw new Error(`fromEnvironment 不能使用保留绑定名 "${envVar}"。`);
    }
    bindings.push(`(name = ${capnpStr(envVar)}, fromEnvironment = ${capnpStr(envVar)})`);
  }

  const modulesCapnp = options.modules
    .map(
      (mod) =>
        `        (name = ${capnpStr(mod.name)}, ${mod.type} = embed ${capnpStr(mod.embedPath)}),`,
    )
    .join("\n");

  const extraServices: string[] = [];
  if (!useMemoryDo) {
    extraServices.push(
      `    (name = "do-storage", disk = (path = ${capnpStr(options.doStorageDir!)}, writable = true)),`,
    );
  }
  if (useR2) {
    extraServices.push(
      `    (name = "blob-disk", disk = (path = ${capnpStr(options.r2Dir as string)}, writable = true)),`,
      `    (name = "r2-bucket", bucket = (path = ${capnpStr(`${name}/r2`)}, localDisk = "blob-disk")),`,
      `    (name = "r2-worker", worker = (`,
      `      modules = [(name = "r2", bundled = "/workerd/r2.js")],`,
      `      compatibilityDate = ${capnpStr(compatDate)},`,
      `      bindings = [(name = "BLOBS", service = "r2-bucket")],`,
      `    )),`,
    );
  }

  let entryService = "main";
  if (options.assets) {
    const assetsConfig = JSON.stringify({
      html_handling: "auto-trailing-slash",
      not_found_handling: "single-page-application",
      ...(options.assets.runWorkerFirst
        ? { run_worker_first: options.assets.runWorkerFirst }
        : {}),
    });
    extraServices.push(
      `    (name = "assets", assets = (`,
      `      path = ${capnpStr(options.assets.dir)},`,
      `      config = ${capnpStr(assetsConfig)},`,
      `      userWorker = "main",`,
      `    )),`,
    );
    entryService = "assets";
  }

  const doStorageLine = useMemoryDo
    ? `      durableObjectStorage = (inMemory = void),`
    : `      durableObjectStorage = (localDisk = "do-storage"),`;

  return [
    "# 由 @vultro/runtime-cloud 自动生成",
    'using Workerd = import "/workerd/workerd.capnp";',
    "",
    "const config :Workerd.Config = (",
    "  services = [",
    '    (name = "main", worker = (',
    "      modules = [",
    modulesCapnp,
    "      ],",
    `      compatibilityDate = ${capnpStr(compatDate)},`,
    ...(uniqueCompatFlags.length > 0
      ? [`      compatibilityFlags = [${uniqueCompatFlags.map(capnpStr).join(", ")}],`]
      : []),
    "      bindings = [",
    ...bindings.map((line) => `        ${line},`),
    "      ],",
    "      durableObjectNamespaces = [",
    `        (className = "VultroDO", uniqueKey = ${capnpStr(`${name}-VultroDO`)}, enableSql = true),`,
    `        (className = "VultroSyncDO", uniqueKey = ${capnpStr(`${name}-VultroSyncDO`)}, enableSql = true),`,
    "      ],",
    doStorageLine,
    "    )),",
    ...extraServices,
    "  ],",
    `  sockets = [(name = "http", address = ${capnpStr(listenAddress)}, http = (), service = ${capnpStr(entryService)})],`,
    ");",
    "",
  ].join("\n");
}
