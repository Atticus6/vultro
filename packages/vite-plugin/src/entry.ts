import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { DocStoreBackend } from "@vultro/core/docstore";
import type { StorageBackend } from "@vultro/core/storage";
import { renderComponentRegistration } from "./components.ts";

/**
 * The Worker entry that Vite injects at compile time.
 *
 * Why a virtual module instead of writing a file into `convex/_generated/`:
 * - `_generated/` must stay identical to the official Convex layout (api /
 *   dataModel / server / components, ...); an extra `app.ts` / `worker.ts` would
 *   confuse users and would also be misreported by codegen's "are the generated
 *   files up to date" check;
 * - the entry is only "schema + every function module + components" combined, so
 *   it can be generated on the fly while Vite reads the module graph; dev and
 *   build share the same logic and nothing is written to disk.
 *
 * The generated entry references modules through Vite root absolute paths
 * (`/convex/...`), so the virtual module itself never needs to know where it
 * lives on disk.
 */

/** Public id of the virtual entry; the wrangler `main` in `vultro.config.ts` points at it. */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

/**
 * Routes that must reach the Worker rather than static assets.
 *
 * These are the Vultro runtime's own endpoints: the Convex HTTP API, system UDFs,
 * file upload / download, HTTP actions, the sync WebSocket and the usage /
 * deployment / log stream management endpoints. The plugin merges them into
 * wrangler's `assets.run_worker_first` automatically, so apps never write them by
 * hand and never lose a request to a 405 from Assets because one prefix was
 * missing.
 */
const VULTRO_WORKER_ROUTES = [
  "/api/*",
  "/_dashboard",
  "/_dashboard/*",
  "/_storage/*",
  "/_http",
  "/_http/*",
  "/_sync/*",
  // Convex Auth / a hand-rolled JWT client validates the access token through it.
  "/.well-known/*",
  "/list_usage_limits",
  "/get_current_usage",
  "/create_usage_limit",
  "/update_usage_limit/*",
  "/delete_usage_limit/*",
  "/pause_deployment",
  "/unpause_deployment",
  "/create_log_stream",
  "/update_log_stream/*",
  "/delete_log_stream/*",
  "/data/*",
  "/health",
] as const;

/** Expands the Worker routes with the API prefix (`/v1` → `/v1/api/*`, ...). */
export function workerFirstRoutes(prefix: string): string[] {
  // Same rule as `normalizeRoutePrefix` in the core config: `v1` and `/v1/` are
  // normalized to `/v1` first, otherwise wrangler's run_worker_first would get
  // invalid patterns such as `v1/api/*` (leading slash missing, never matching).
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  const normalized = trimmed ? `/${trimmed}` : "";
  return VULTRO_WORKER_ROUTES.map((route) => `${normalized}${route}`);
}

/** Resolved id used internally by Vite; the leading `\0` keeps it from looking like a real file. */
export const RESOLVED_VIRTUAL_ENTRY_ID = `\0${VIRTUAL_ENTRY_ID}`;

/** Serializable options that the generated entry passes to `createRuntime`. */
export interface EntryRuntimeOptions {
  prefix?: string;
  /** Kept in sync with `VultroCloudflareDocstore` in `@vultro/core/config`. */
  docstore?: "sqlite" | "d1" | "sharded" | "postgres" | "mysql";
  d1ShardCount?: number;
  /** File storage backend chosen by the config layer; the generated entry imports its package from it. */
  storage?: StorageBackend;
  /** Document store backend chosen by the config layer; the generated entry imports its package from it. */
  docStore?: DocStoreBackend;
}

/**
 * Lines that initialize `CONVEX_CLOUD_URL` inside the generated entry.
 *
 * Components such as Convex Auth read this environment variable at runtime to
 * validate a token's issuer. Setting it in the generated entry (rather than in
 * the Runtime) keeps several Runtimes in one process from overwriting each
 * other's cloud URL.
 */
export function convexCloudUrlSetupLines(prefix?: string): string[] {
  // Normalize to the `/v1` form so `v1`, `v1/` and `/v1/` all work, and address
  // concatenation cannot produce something like `https://example.comv1` without
  // the slash.
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  const normalized = trimmed ? `/${trimmed}` : "";
  return [
    "// The Convex Auth component validates the access token issuer with CONVEX_CLOUD_URL.",
    'const __vultroCloudBase = (process.env.VULTRO_DEPLOYMENT_URL ?? "http://localhost").replace(/\\/+$/, "");',
    `process.env.CONVEX_CLOUD_URL ??= __vultroCloudBase + ${JSON.stringify(normalized)};`,
    "",
  ];
}

/** Supported source extensions, matching codegen's scanning rules. */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/**
 * Project information needed to render the virtual entry.
 */
export interface VirtualEntryInput {
  /** Project root, used to turn file paths into Vite root absolute paths. */
  rootDir: string;
  /** The `convex/` directory (absolute path). */
  convexDir: string;
  /** Options that `entry` in `defineConfig` passes to `createRuntime`. */
  entryOptions?: EntryRuntimeOptions;
  /**
   * Absolute path of `cloudflare.frameworkEntry`.
   *
   * When present, a composed default export is generated: requests under
   * `prefix` go to the Vultro runtime and everything else is forwarded to this
   * entry's default export (`{ fetch }`).
   */
  frameworkEntry?: string;
}

/**
 * Scans the module files under `convex/`.
 *
 * The filter rules match the CLI: skip `_generated`, `node_modules`, hidden
 * directories, declaration files, test files and `convex.config.*`, keeping only
 * the sources that are loaded as modules.
 */
export function listConvexSourceFiles(convexDir: string): string[] {
  const files: string[] = [];

  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // Return an empty list when the directory is gone; real errors are reported by codegen.
      return;
    }

    for (const entry of entries) {
      if (entry.name === "_generated" || entry.name === "node_modules") continue;
      if (entry.name.startsWith(".")) continue;

      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      if (!SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      if (entry.name.endsWith(".d.ts")) continue;
      if (/\.(test|spec)\.[^.]+$/.test(entry.name)) continue;
      if (/^convex\.config\.[^.]+$/.test(entry.name)) continue;
      // auth.config only describes identity providers and is never mapped as a runtime module.
      if (/^auth\.config\.[^.]+$/.test(entry.name)) continue;

      files.push(fullPath);
    }
  };

  walk(convexDir);
  return files.sort((left, right) => left.localeCompare(right));
}

/** Turns an absolute path into a Vite root absolute path, always using `/`. */
function vitePath(rootDir: string, filePath: string): string {
  return `/${relative(rootDir, filePath).split(sep).join("/")}`;
}

/** Module name: relative to `convex/`, without the extension, using `/` (matching Convex module paths). */
function moduleName(convexDir: string, filePath: string): string {
  const relativePath = relative(convexDir, filePath).split(sep).join("/");
  const extension = extname(relativePath);
  return relativePath.slice(0, relativePath.length - extension.length);
}

/** Tells whether the schema uses a default export or a named `schema` export. */
function schemaExportKind(filePath: string): "default" | "schema" {
  let source = "";
  try {
    source = readFileSync(filePath, "utf8");
  } catch {
    return "default";
  }
  if (/\bexport\s+default\b/.test(source)) return "default";
  if (/\bexport\s+(?:const|let|var)\s+schema\b/.test(source)) return "schema";
  return "default";
}

/**
 * Renders the virtual entry source.
 *
 * The schema may be a default export or a named `schema` export (the same
 * compatibility policy as codegen). The source is read once up front to detect the
 * export shape, so both import forms are never emitted together and trigger build
 * warnings.
 */
export function renderVirtualEntry(input: VirtualEntryInput): string {
  const files = listConvexSourceFiles(input.convexDir);
  const schemaPath = files.find((file) =>
    /(^|\/)schema\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file),
  );

  const modules = files
    .filter((file) => file !== schemaPath)
    .map((file) => ({
      name: moduleName(input.convexDir, file),
      filePath: file,
    }))
    // Root-level helpers other than `convex/schema.ts` are kept; a module without
    // functions only becomes an empty module inside the runtime and never joins the
    // api, so this is safe.
    .filter((module) => module.name.length > 0);

  const lines: string[] = [
    "/* eslint-disable */",
    "/**",
    " * Injected by @vultro/vite-plugin at Vite compile time; nothing is written to disk.",
    " * The business module list comes from a static scan of convex/, and _generated/ keeps the standard Convex layout.",
    " */",
    "",
    'import { createRuntime } from "@vultro/runtime-cf";',
  ];

  if (schemaPath) {
    const kind = schemaExportKind(schemaPath);
    const specifier = JSON.stringify(vitePath(input.rootDir, schemaPath));
    lines.push(
      kind === "schema"
        ? `import { schema as __schema } from ${specifier};`
        : `import __schema from ${specifier};`,
    );
  }
  modules.forEach((module, index) => {
    lines.push(
      `import * as __module_${index} from ${JSON.stringify(
        vitePath(input.rootDir, module.filePath),
      )};`,
    );
  });

  lines.push("", ...renderComponentRegistration(input.rootDir, input.convexDir));
  lines.push("", ...convexCloudUrlSetupLines(input.entryOptions?.prefix));
  // frameworkEntry composition mode: the custom entry is bundled into the Worker
  // output together with the business modules, and the runtime splits routes by
  // prefix (see the default export below).
  if (input.frameworkEntry) {
    lines.push(
      `import __vultroFramework from ${JSON.stringify(vitePath(input.rootDir, input.frameworkEntry))};`,
    );
  }
  if (schemaPath) {
    lines.push("const schema = __schema;");
  } else {
    lines.push("const schema = undefined;");
  }
  lines.push("");
  lines.push("export const modules = {");
  modules.forEach((module, index) => {
    lines.push(`  ${JSON.stringify(module.name)}: __module_${index},`);
  });
  lines.push("};");
  lines.push("");

  const runtimeOptions: string[] = [];
  if (input.entryOptions?.prefix) {
    runtimeOptions.push(`prefix: ${JSON.stringify(input.entryOptions.prefix)}`);
  }
  if (input.entryOptions?.docstore) {
    runtimeOptions.push(`docstore: ${JSON.stringify(input.entryOptions.docstore)}`);
  }
  if (input.entryOptions?.d1ShardCount !== undefined) {
    runtimeOptions.push(`d1ShardCount: ${input.entryOptions.d1ShardCount}`);
  }
  if (input.entryOptions?.storage) {
    const storage = input.entryOptions.storage;
    lines.push(
      `import { ${storage.exportName} as __vultroStorage } from ${JSON.stringify(
        storage.module,
      )};`,
    );
    runtimeOptions.push(
      `storage: __vultroStorage(${JSON.stringify(storage.options ?? {})})`,
    );
  }
  if (input.entryOptions?.docStore) {
    const docStore = input.entryOptions.docStore;
    // Load the implementation (which registers create) before importing the pure
    // selector; that way the config file alone never drags core runtime code into
    // Node's strip-only TS loader.
    lines.push(`import ${JSON.stringify(`${docStore.module}/runtime`)};`);
    lines.push(
      `import { ${docStore.exportName} as __vultroDocStore } from ${JSON.stringify(
        docStore.module,
      )};`,
    );
    runtimeOptions.push(
      `docStore: __vultroDocStore(${JSON.stringify(docStore.options ?? {})})`,
    );
  }
  const suffix = runtimeOptions.length > 0 ? `\n  ${runtimeOptions.join(",\n  ")},` : "";

  lines.push(`const runtime = createRuntime({
  schema,
  modules,
  components,${suffix}
});

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
`);

  /** The Worker's HTTP / WebSocket / static asset entry. */
  if (input.frameworkEntry) {
    // Composed default export: requests under the prefix (Vultro API / sync /
    // system endpoints) go to the runtime worker, the rest go to the custom
    // framework entry's default export. The config layer already validated a
    // non-empty prefix; this is a second guard: `/` normalizes to an empty string,
    // and concatenating it would yield `//` and leak every `/api/*` path to the
    // custom entry.
    const normalizedPrefix = (input.entryOptions?.prefix ?? "")
      .trim()
      .replace(/^\/+|\/+$/g, "");
    if (!normalizedPrefix) {
      throw new Error(
        'cloudflare.frameworkEntry needs a non-empty prefix other than "/" (for example "/v1"), otherwise the route boundary between Vultro and the custom entry cannot be drawn.',
      );
    }
    const routePrefix = `/${normalizedPrefix}`;
    lines.push(`
// cloudflare.frameworkEntry composition mode:
// - <prefix>/**  -> Vultro runtime (API / sync / system endpoints);
// - everything else -> the custom entry's default export.fetch.
// Static assets stay assets-first: requests that hit Assets are returned by
// Cloudflare directly and only misses reach the custom entry; call
// env.ASSETS.fetch to read a static asset yourself.
// (The plugin already injects run_worker_first per prefix, so Vultro API requests
// reach the Worker first.)
// Note: the virtual entry is parsed as plain JS by the Cloudflare dev runner, so
// no TypeScript annotations here.
const __vultroRoutePrefix = ${JSON.stringify(routePrefix)};
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (
      __vultroRoutePrefix &&
      (pathname === __vultroRoutePrefix ||
        pathname.startsWith(__vultroRoutePrefix + "/"))
    ) {
      return runtime.worker.fetch(request, env, ctx);
    }
    const handler = __vultroFramework?.fetch;
    if (typeof handler !== "function") {
      return new Response(
        "the default export of cloudflare.frameworkEntry must provide fetch(request, env, ctx)",
        { status: 500 },
      );
    }
    return handler.call(__vultroFramework, request, env, ctx);
  },
};`);
  } else {
    lines.push(`
/** The Worker's HTTP / WebSocket / static asset entry. */
export default runtime.worker;`);
  }

  return lines.join("\n");
}
