/**
 * ============================================================================
 * Minimal workerd Cap'n Proto config generation
 * ============================================================================
 *
 * Bypasses the whole heavyweight layer of `wrangler.json` and
 * `@cloudflare/vite-plugin` and generates the native `workerd` `.capnp` config
 * directly for the Vultro Worker + Durable Objects (`VultroDO` / `VultroSyncDO`).
 */

/** Worker module definition (the main ESM file or an accompanying native `.wasm` asset). */
export interface WorkerdModuleSpec {
  /** Module reference name (relative to the output directory, for example `"worker.mjs"` or `"argon2-xxx.wasm"`). */
  name: string;
  /** Module type; `workerd` forbids compiling Wasm at runtime, so `.wasm` must be embedded precompiled with `"wasm"`. */
  type: "esModule" | "wasm" | "text" | "json" | "data";
  /** File path (renders `embed "<path>"`). */
  embedPath: string;
}

/** Minimal options for building a Vultro `workerd.capnp`. */
export interface WorkerdCapnpOptions {
  /** Deployment name (used as the DO `uniqueKey` prefix and R2 bucket identifier); defaults to `"vultro"`. */
  name?: string;
  /** Module list after bundling (must contain the main entry `worker.mjs` at least). */
  modules: WorkerdModuleSpec[];
  /** workerd compatibilityDate; defaults to `"2026-11-29"`. */
  compatibilityDate?: string;
  /** Extra compatibilityFlags; `"nodejs_compat"` is included by default when `compatibilityDate < "2026-08-04"`. */
  compatibilityFlags?: string[];
  /** HTTP listen address; defaults to `"127.0.0.1:0"` (a random free port is assigned through `--control-fd`). */
  listenAddress?: string;
  /** Local disk directory for DO SQLite; omitted or `"inMemory"` keeps everything in memory. */
  doStorageDir?: string | "inMemory";
  /**
   * Enables local R2 (`workerd`'s built-in `ClusterBucket` + `/workerd/r2.js`).
   * A string is the local disk directory; `false` disables it (file bytes stay in DO
   * SQLite only).
   */
  r2Dir?: string | false;
  /** Static asset directory (in production builds `workerd`'s built-in `AssetsService` hosts the SPA directly). */
  assets?: {
    dir: string;
    runWorkerFirst?: string[];
  };
  /** Text environment variables injected into the Worker `env` (such as `VULTRO_TRUST_LOCALHOST`). */
  vars?: Record<string, string>;
  /** Names of host environment variables passed through to the Worker `env` (such as `VULTRO_ADMIN_TOKEN`). */
  fromEnvironment?: string[];
}

/** Cap'n Proto double-quoted string escaping. */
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
 * Renders the minimal `workerd.capnp` config text.
 */
export function renderWorkerdCapnp(options: WorkerdCapnpOptions): string {
  if (options.modules.length === 0) {
    throw new Error("renderWorkerdCapnp needs at least one Worker module.");
  }
  const firstModule = options.modules[0];
  if (!firstModule) {
    throw new Error("renderWorkerdCapnp needs at least one Worker module.");
  }
  // workerd runs the **first** module in modules as the Worker entry (not the first
  // ES module), so the caller must put the entry first in the list; the bundler's normal
  // output (orderedChunks) already satisfies that. A wrong order fails here instead of
  // during runtime debugging.
  if (firstModule.type !== "esModule") {
    throw new Error(
      "renderWorkerdCapnp requires modules[0] to be the Worker entry (esModule type).",
    );
  }

  const name = options.name ?? "vultro";
  const compatDate = options.compatibilityDate ?? "2026-11-29";
  // workerd >= 2026-08-04 bundles nodejs_compat by default, and passing
  // nodejs_compat(_v2) explicitly is an error.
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
      throw new Error(`vars cannot use the reserved binding name "${key}".`);
    }
    bindings.push(`(name = ${capnpStr(key)}, text = ${capnpStr(value)})`);
  }
  for (const envVar of options.fromEnvironment ?? []) {
    if (reservedBindings.has(envVar)) {
      throw new Error(
        `fromEnvironment cannot use the reserved binding name "${envVar}".`,
      );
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
    "# Generated automatically by @vultro/runtime-cloud",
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
