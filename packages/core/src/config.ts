import { relative, resolve, sep } from "node:path";
import type { DocStoreBackend } from "./docstore.ts";
import type { StorageBackend } from "./storage/factory.ts";

/**
 * ============================================================================
 * defineConfig for vultro.config.ts
 * ============================================================================
 *
 * One application config can describe several runtimes:
 *
 * ```ts
 * export default defineConfig({
 *   convexDir: "convex",
 *   runtime: "bun",
 *   bun: { port: 3000 },
 *   cloudflare: { worker: { ... } },
 * });
 * ```
 *
 * - `runtime` selects the runtime the current deployment actually uses;
 * - `prefix` is the API route prefix shared by all runtimes;
 * - `cloudflare` / `bun` hold the platform-specific settings;
 * - a wrangler config object is only generated for `runtime: "cloudflare"`.
 *
 * The Worker entry itself is never written to disk: `@vultro/vite-plugin`
 * injects `virtual:vultro/entry` at compile time, keeping `convex/_generated/`
 * in the standard Convex layout.
 */

/** Supported runtimes. */
export type VultroRuntime = "cloudflare" | "bun" | "node" | "cloud";

/** Common serializable options passed to `createRuntime` by the generated Worker entry. */
export interface VultroEntryOptions {
  /** API route prefix, for example `"/v1"`; an empty string means no prefix. */
  prefix?: string;
}

/**
 * Normalized entry options (internal metadata).
 *
 * `docstore` / `d1ShardCount` only make sense for Cloudflare and are derived
 * from `cloudflare.docstore` / `cloudflare.d1ShardCount`, so they are no longer
 * part of the public `entry` config.
 */
/** Cloudflare's built-in document store backends (external SQL is provided by docstore packages). */
export type VultroCloudflareDocstore = "sqlite" | "d1" | "sharded" | "mysql";

export interface ResolvedEntryOptions extends VultroEntryOptions {
  docstore?: VultroCloudflareDocstore | "postgres";
  d1ShardCount?: number;
  /**
   * File storage backend selected in the config (`storage: s3Storage()` and so on).
   *
   * Only the module / export name / serializable options are stored; the
   * generated entry imports the matching package from them. When unset the
   * runtime applies its default (CF: R2, Bun/Node: local folder).
   */
  storage?: StorageBackend;
}

/**
 * Normalizes the API prefix into the `"/v1"` form; an empty string mounts at the root.
 *
 * The config accepts `"v1"`, `"/v1"`, `"v1/"`, `"/v1/"` and similar spellings.
 * Normalizing before passing the value to the generated entry, wrangler's
 * `run_worker_first` and the dev proxy keeps consumers from joining the slash
 * themselves and producing invalid routes such as `v1/api/*` (missing leading
 * slash, which wrangler will not match) or `//api/*` (duplicated slash).
 */
export function normalizeRoutePrefix(prefix?: string): string {
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * Validates that the backend selected in the config works on the current runtime.
 *
 * This runs inside `resolveVultroConfig()`, which both dev server startup and
 * `vite build` go through, so a misconfiguration fails at startup / bundle time
 * instead of only when a request arrives (for example using the local-folder
 * backend, which depends on `node:fs`, on Cloudflare).
 */
function assertBackendRuntimes(
  field: "storage" | "docStore",
  backend: { name?: string; runtimes?: readonly string[]; module?: string },
  runtime: VultroRuntime,
): void {
  if (!backend.name) {
    throw new Error(
      `${field} backend is missing a name, so its runtimes cannot be determined.`,
    );
  }
  if (!Array.isArray(backend.runtimes) || backend.runtimes.length === 0) {
    throw new Error(
      `${field} backend "${backend.name}" is missing runtimes; declare the supported runtime list in the package.`,
    );
  }
  if (!backend.runtimes.includes(runtime)) {
    const module = backend.module ? ` (${backend.module})` : "";
    throw new Error(
      `${field} backend "${backend.name}"${module} does not support runtime "${runtime}"; available runtimes: ${backend.runtimes.join(", ")}.`,
    );
  }
}

/** D1 binding configuration. */
export interface VultroD1Options {
  name: string;
  /** Number of shards in sharded mode; 0 / omitted means a single database. */
  shards?: number;
  /** Database name of each shard; defaults to `${name}-shard-${i}`. */
  shardNames?: string[];
  /** database_id used for deployment; a placeholder may be kept for local development. */
  databaseId?: string;
}

/** Fields shared by the Cloudflare platform config. */
interface VultroCloudflareCommon {
  /**
   * Cloudflare account id.
   *
   * Written to `account_id` in the wrangler config, which `wrangler deploy` uses
   * directly; when omitted wrangler reads the `CLOUDFLARE_ACCOUNT_ID` env var.
   */
  accountId?: string;
  /** Base Worker config: name / compatibilityDate / assets / placement / triggers and more. */
  worker: {
    /** Worker name; also used for the DO binding's `worker` field. */
    name: string;
    /** Compatibility date, for example `"2026-11-23"`. */
    compatibilityDate: string;
    /** Extra compatibility flags; `nodejs_compat` is always added. */
    compatibilityFlags?: string[];
    /** Static assets and SPA fallback; uses wrangler's snake_case fields. */
    assets?: Record<string, unknown>;
    /** Smart Placement and friends; passed through to wrangler. */
    placement?: Record<string, unknown>;
    /** Other wrangler Worker fields (triggers / limits / observability ...). */
    [key: string]: unknown;
  };
  /** Number of shards for the sharded docstore; usually derived from `d1.shards`. */
  d1ShardCount?: number;
  /**
   * File storage backend; one package per backend, for example:
   *
   * ```ts
   * import { r2Storage } from "@vultro/storage-r2";
   * cloudflare: { storage: r2Storage() }
   * ```
   *
   * When omitted, CF uses R2 by default (falling back to DO SQLite base64 when
   * R2 is not bound).
   */
  storage?: StorageBackend;
  /**
   * Document store backend; one package per backend, for example:
   *
   * ```ts
   * import { pgStore } from "@vultro/docstore-postgres";
   * cloudflare: { docStore: pgStore() }
   * ```
   *
   * Choose either this or the `docstore` string; setting both is an error.
   */
  docStore?: DocStoreBackend;
  /** R2 file storage; a string is shorthand for `{ name }`. */
  r2?: { name: string } | string | false;
  /**
   * Environment variable name (secret) holding the MySQL connection string,
   * default `VULTRO_MYSQL_URL`.
   *
   * Only the variable name is declared; its value is injected with
   * `wrangler secret put VULTRO_MYSQL_URL`.
   */
  mysql?: { urlVar?: string } | boolean;
  /** Sync sharding config; written to `VULTRO_SYNC_SHARDS` / `VULTRO_SYNC_REGIONS`. */
  sync?: { shards?: number; regions?: string };
  /**
   * Extra text variables, written to wrangler `vars`.
   *
   * **Only non-sensitive values belong here.** Never put secrets (API tokens,
   * admin keys, ...) in the config: use `.dev.vars` locally and
   * `wrangler secret put` in production.
   */
  env?: Record<string, string | number | boolean>;
  /** Vectorize index binding; omitted / `false` means it is not declared. */
  vectorize?: { index: string; binding?: string } | false;
  /**
   * Custom framework entry (relative to root, for example `"src/index.ts"`).
   *
   * When set, the framework still generates and owns the main Worker entry
   * (exporting the DO classes and composing the default export): requests under
   * `prefix` go to the Vultro runtime via a precise `assets.run_worker_first`
   * route, while everything else stays assets-first — a matching static asset is
   * returned directly by Cloudflare Assets, and only misses reach the default
   * export (`{ fetch }`) of this entry. Call `env.ASSETS.fetch()` when you need
   * to read static assets yourself; note that requests already served by Assets
   * can no longer be intercepted by the entry.
   *
   * **A non-empty top-level `prefix` is required**: the framework uses it to
   * draw the boundary between the Vultro API and the custom entry, and `"/"` or
   * an empty string cannot split the routes unambiguously.
   */
  frameworkEntry?: string;
}

/**
 * Cloudflare-specific configuration.
 *
 * Type-level constraint: `docstore: "d1" | "sharded"` requires `d1`; when
 * `docstore` is omitted (default `"sqlite"`) no D1 binding has to be declared.
 */
export type VultroCloudflareOptions = VultroCloudflareCommon &
  (
    | {
        /** Default `"sqlite"`: documents live in Durable Object SQLite. */
        docstore?: "sqlite";
        /** D1 binding; `false` means it is not declared. */
        d1?: VultroD1Options | false;
      }
    | {
        /** Documents go directly to D1 / sharded D1; `d1` is required. */
        docstore: "d1" | "sharded";
        d1: VultroD1Options;
      }
    | {
        /** Documents live in external MySQL; the connection string comes from the `mysql` secret. */
        docstore: "mysql";
        mysql?: { urlVar?: string } | boolean;
      }
  );

/** Bun-specific configuration. */
export interface VultroBunOptions {
  /** HTTP port, default 3000. */
  port?: number;
  /** Listen address, default `0.0.0.0`. */
  hostname?: string;
  /** Data directory (SQLite + file bytes), default `"<app>/.vultro"`. */
  dataDir?: string;
}

/** Cloud (minimal `workerd`-based self-hosted runtime) specific configuration. */
export interface VultroCloudOptions {
  /** HTTP port (production server and dev preview), default 8790. */
  port?: number;
  /** Listen address, default `127.0.0.1`. */
  hostname?: string;
  /** Data directory (DO SQLite and local R2 disk), default `"<app>/.vultro"`. */
  dataDir?: string;
  /** Optional path to a custom `workerd` binary, overriding the bundled `workerd` package. */
  workerdBin?: string;
  /** Whether to enable local R2 (`workerd` `ClusterBucket`), default `true`. */
  r2?: boolean;
  /** `workerd` compatibilityDate, default `"2026-11-29"`. */
  compatibilityDate?: string;
  /** Extra non-sensitive environment variables (injected into the Worker `env`). */
  env?: Record<string, string | number | boolean>;
}

/**
 * User config (the input of `vultro.config.ts`).
 *
 * Modelled after Nitro's `NitroConfig`: this only expresses **user intent** and
 * everything is optional; defaults, platform presets and path normalization are
 * handled by the resolver chain in `resolveVultroConfig()`.
 */
export interface VultroConfig {
  /** Project root; default `process.cwd()`. */
  root?: string;
  /** Path of `convex/` relative to root, default `"convex"`. */
  convexDir?: string;
  /** Runtime used by the current deployment; default `"node"` when omitted. */
  runtime?: VultroRuntime;
  /** API route prefix, for example `"/v1"`; an empty string means no prefix. Shared by all runtimes. */
  prefix?: string;
  /**
   * Custom entry file (relative to root).
   *
   * When omitted the Vite plugin injects a virtual entry at compile time.
   */
  entry?: string;
  /** Cloudflare config; `worker` is required for `runtime: "cloudflare"`. */
  cloudflare?: VultroCloudflareOptions;
  /** Bun config; optional for `runtime: "bun"`. */
  bun?: VultroBunOptions;
  /** Node config; same fields as Bun (port / listen address / data directory). */
  node?: VultroBunOptions;
  /** Cloud config (based on workerd); optional for `runtime: "cloud"`. */
  cloud?: VultroCloudOptions;
}

/**
 * Virtual module id of the generated entry.
 *
 * `_generated/` keeps the standard Convex artifacts (api / dataModel / server /
 * components) and the Worker entry is never written to disk; it is injected by
 * `@vultro/vite-plugin` in `resolveId` / `load`.
 */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

/** Resolved Bun / Node config (with defaults applied). */
export interface ResolvedBunConfig {
  port: number;
  hostname: string;
  dataDir: string;
}

/** Node resolves to the same shape as Bun. */
export type ResolvedNodeConfig = ResolvedBunConfig;

/** Resolved Cloud (workerd) config (with defaults applied). */
export interface ResolvedCloudConfig {
  port: number;
  hostname: string;
  dataDir: string;
  workerdBin?: string;
  r2: boolean;
  compatibilityDate: string;
  env: Record<string, string>;
}

/** Minimal subset of the wrangler config; other fields are passed through unchanged. */
export interface WranglerConfig {
  $schema?: string;
  name: string;
  /** Cloudflare account id (wrangler's `account_id`). */
  account_id?: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  main: string;
  assets?: Record<string, unknown>;
  placement?: Record<string, unknown>;
  durable_objects?: {
    bindings: Array<{ name: string; class_name: string }>;
  };
  migrations?: Array<{ tag: string; new_sqlite_classes: string[] }>;
  d1_databases?: Array<{
    binding: string;
    database_name: string;
    database_id: string;
  }>;
  r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  vectorize?: Array<{ binding: string; index_name: string }>;
  vars?: Record<string, string>;
  [key: string]: unknown;
}

/**
 * Metadata key attached to the config object.
 *
 * It is attached as a **non-enumerable** property so JSON serialization and
 * spread do not leak it into other tools; the Vite plugin only needs to read
 * `convexDir` / the entry path through this string key.
 */
export const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** Metadata attached to the config object. */
export interface VultroConfigMetadata {
  /** Project root (absolute path). */
  rootDir: string;
  /** The `convex/` directory (absolute path). */
  convexDir: string;
  /** The current runtime. */
  runtime: VultroRuntime;
  /** The Worker entry actually used: the virtual module id for generated entries, otherwise an absolute path. */
  entryPath: string;
  /** Options passed to `createRuntime` for generated entries; undefined for custom entries. */
  entryOptions: ResolvedEntryOptions | undefined;
  /** Whether the entry is injected by the Vite plugin at compile time (false means a custom entry). */
  generatedEntry: boolean;
  /** Resolved result for `runtime: "bun"` (port / listen address / data directory). */
  bun?: ResolvedBunConfig;
  /** Resolved result for `runtime: "node"` (port / listen address / data directory). */
  node?: ResolvedNodeConfig;
  /** Resolved result for `runtime: "cloud"` (workerd listen / storage / env vars). */
  cloud?: ResolvedCloudConfig;
  /** Storage backend name shown in the startup banner / agent status (including runtime defaults). */
  storageName?: string;
  /** Document store backend name shown in the startup banner / agent status (including defaults). */
  docStoreName?: string;
  /**
   * Resolved `cloudflare.frameworkEntry` (absolute path).
   *
   * When present, the framework-generated main entry composes it in: requests
   * under `prefix` go to the Vultro runtime and everything else is forwarded to
   * this entry's default export.
   */
  frameworkEntry?: string;
}

/** Normalized config (Nitro's `NitroOptions` equivalent). */
export interface VultroOptions {
  /** The current runtime. */
  runtime: VultroRuntime;
  /** Absolute path of `convex/`. */
  convexDir: string;
  /** Project root. */
  rootDir: string;
  /** Custom entry path (returned as-is so tools can read it). */
  entry: string | undefined;
  /** Wrangler config object for `runtime: "cloudflare"`. */
  wrangler?: WranglerConfig;
  /** Resolved result for `runtime: "bun"`. */
  bun?: ResolvedBunConfig;
  /** Resolved result for `runtime: "node"`. */
  node?: ResolvedNodeConfig;
  /** Resolved result for `runtime: "cloud"`. */
  cloud?: ResolvedCloudConfig;
  /** Project structure metadata attached to the object (non-enumerable). */
  [VULTRO_CONFIG_METADATA_KEY]?: VultroConfigMetadata;
}

/** Compatibility alias: older code refers to the normalized result as `VultroResolvedConfig`. */
export type VultroResolvedConfig = VultroOptions;

/** Reads the metadata attached by `defineConfig`; returns undefined when the value is not a Vultro config. */
export function readVultroConfigMetadata(
  config: unknown,
): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * Declares the Vultro application config.
 *
 * ```ts
 * export default defineConfig({
 *   convexDir: "convex",
 *   runtime: "cloudflare",
 *   prefix: "/v1",
 *   cloudflare: {
 *     docstore: "d1",
 *     worker: { name: "play", compatibilityDate: "2026-11-23" },
 *     d1: { name: "vultro-play" },
 *     r2: { name: "vultro-play-storage" },
 *   },
 * });
 * ```
 */
export function defineConfig(config: VultroConfig): VultroConfig {
  // Like Nitro's `defineConfig`, this only narrows the type; defaults, platform
  // presets and path normalization are left to `resolveVultroConfig()` so that
  // evaluating the config file stays free of side effects.
  return config;
}

/**
 * Normalizes the user config: defaults → runtime preset → entry / paths → platform config.
 *
 * Mirrors Nitro's `loadOptions()` plus a set of `resolve*Options()` resolvers:
 * - `resolveRuntime`: default `"node"`;
 * - `resolvePaths`: rootDir / convexDir;
 * - `resolveEntry`: virtual or custom entry;
 * - `resolveCloudflare` / `resolveBun`: only the branch of the current runtime.
 */
export function resolveVultroConfig(config: VultroConfig): VultroOptions {
  const options: VultroConfig = { runtime: "node", ...config };
  const runtime = options.runtime ?? "node";
  const rootDir = resolve(options.root ?? process.cwd());
  const convexDir = resolve(rootDir, options.convexDir ?? "convex");
  // Normalize once during resolution so every downstream consumer (generated
  // entry, wrangler routes, dev proxy) sees the same `"/v1"` shape.
  const canonicalPrefix = normalizeRoutePrefix(options.prefix);
  const customEntry = options.entry;
  const generatedEntry = customEntry === undefined;
  const entrySpecifier =
    customEntry === undefined
      ? VIRTUAL_ENTRY_ID
      : `./${toPosix(relative(rootDir, resolve(rootDir, customEntry)))}`;
  const entryPath =
    customEntry === undefined ? entrySpecifier : resolve(rootDir, customEntry);

  const cloudflare = runtime === "cloudflare" ? options.cloudflare : undefined;
  // Backend package selectors: the cloudflare-specific field wins, then the
  // top-level one (shared by Bun / Node).
  const storageBackend = (cloudflare as { storage?: StorageBackend } | undefined)
    ?.storage;
  const docStoreBackend = (cloudflare as { docStore?: DocStoreBackend } | undefined)
    ?.docStore;
  if (storageBackend) {
    assertBackendRuntimes("storage", storageBackend, runtime);
    if (!storageBackend.module || !storageBackend.exportName) {
      throw new Error(
        `storage backend "${storageBackend.name}" is missing module / exportName; use the selector exported by the backend package (such as r2Storage()).`,
      );
    }
  }
  if (docStoreBackend) {
    assertBackendRuntimes("docStore", docStoreBackend, runtime);
  }
  if (docStoreBackend && (cloudflare as { docstore?: string } | undefined)?.docstore) {
    throw new Error(
      "cloudflare.docStore and cloudflare.docstore cannot be set together: the former is a backend package selector, the latter is the string shorthand.",
    );
  }
  if (cloudflare) {
    const docstore =
      docStoreBackend?.name ?? (cloudflare as { docstore?: string }).docstore;
    const d1 = (cloudflare as { d1?: unknown }).d1;
    const mysql = (cloudflare as { mysql?: unknown }).mysql;
    if ((docstore === "d1" || docstore === "sharded") && !d1) {
      throw new Error(
        `cloudflare.docstore: "${docstore}" requires cloudflare.d1 as well.`,
      );
    }
    if (
      docstore === "sharded" &&
      d1 &&
      typeof d1 === "object" &&
      !(d1 as { shards?: number }).shards
    ) {
      throw new Error(
        'cloudflare.docstore: "sharded" requires cloudflare.d1.shards > 0.',
      );
    }
    // External MySQL must declare the connection string variable name
    // explicitly, otherwise the runtime silently falls back.
    if (docstore === "mysql" && !mysql) {
      throw new Error('cloudflare.docstore: "mysql" requires cloudflare.mysql.');
    }
    // The frameworkEntry composition mode must use the top-level prefix to draw
    // the route boundary: requests under prefix go to the Vultro runtime and
    // the rest to the custom entry. Without a prefix the routes cannot be split
    // unambiguously (custom API paths may collide with Vultro's /api/*).
    if ((cloudflare as { frameworkEntry?: string }).frameworkEntry) {
      // After normalization (see canonicalPrefix) it must be non-empty: the
      // runtime treats `/v1`, `v1/` and `/v1/` as the same mount point, and `/`
      // normalizes to an empty string. Allowing `/` would make the generated
      // dispatcher build a `//` prefix, which drops Vultro paths such as
      // `/api/*` into the custom entry. Only a non-empty prefix splits routes
      // unambiguously.
      if (!canonicalPrefix) {
        throw new Error(
          'cloudflare.frameworkEntry requires a non-empty top-level prefix (for example "/v1"): the framework uses it to draw the boundary between the Vultro API and the custom entry, and "/" or an empty string makes Vultro routes unmatchable.',
        );
      }
      if (options.entry) {
        throw new Error(
          "cloudflare.frameworkEntry and the top-level entry cannot be set together: the former lets the framework compose the entry, the latter takes over the main Worker entry entirely.",
        );
      }
    }
  }
  const entryOptions: ResolvedEntryOptions | undefined = generatedEntry
    ? {
        ...(canonicalPrefix ? { prefix: canonicalPrefix } : {}),
        ...(storageBackend ? { storage: storageBackend } : {}),
        ...(docStoreBackend ? { docStore: docStoreBackend } : {}),
        ...(cloudflare
          ? {
              docstore:
                docStoreBackend?.name ??
                (cloudflare as { docstore?: VultroCloudflareDocstore }).docstore ??
                "sqlite",
              ...(cloudflare.d1ShardCount !== undefined
                ? { d1ShardCount: cloudflare.d1ShardCount }
                : {}),
            }
          : {}),
      }
    : undefined;

  const resolved: VultroOptions = {
    runtime,
    rootDir,
    convexDir,
    entry: options.entry,
  };

  if (runtime === "cloudflare") {
    if (!options.cloudflare) {
      throw new Error(
        'runtime: "cloudflare" requires a `cloudflare.worker` configuration.',
      );
    }
    // Backend package selectors (pgStore() and so on) are normalized into a
    // docstore string before the wrangler config is written, so the D1 binding
    // generation logic is shared verbatim with the old configuration format.
    const cloudflareForWrangler = docStoreBackend
      ? ({
          ...options.cloudflare,
          docstore: docStoreBackend.name,
        } as VultroCloudflareOptions)
      : options.cloudflare;
    resolved.wrangler = buildWranglerConfig(
      cloudflareForWrangler,
      rootDir,
      entrySpecifier,
    );
  } else if (runtime === "bun") {
    resolved.bun = resolveBunConfig(options.bun, rootDir);
  } else if (runtime === "cloud") {
    resolved.cloud = resolveCloudConfig(options.cloud, rootDir);
  } else {
    resolved.node = resolveBunConfig(options.node, rootDir);
  }

  // Backend names for the startup banner / agent status: an explicit choice
  // wins, otherwise the runtime default is shown.
  const storageName =
    storageBackend?.name ??
    (runtime === "cloudflare"
      ? cloudflare?.r2 === false
        ? "sqlite"
        : "r2"
      : runtime === "cloud"
        ? options.cloud?.r2 === false
          ? "sqlite"
          : "r2"
        : "local");
  const docStoreName =
    docStoreBackend?.name ??
    (cloudflare as { docstore?: string } | undefined)?.docstore ??
    "sqlite";
  const metadata: VultroConfigMetadata = {
    rootDir,
    convexDir,
    runtime,
    entryPath,
    entryOptions,
    generatedEntry,
    storageName,
    docStoreName,
    ...(resolved.bun ? { bun: resolved.bun } : {}),
    ...(resolved.node ? { node: resolved.node } : {}),
    ...(resolved.cloud ? { cloud: resolved.cloud } : {}),
    // frameworkEntry only exists for cloudflare in composition mode; resolve it
    // to an absolute path, and the vite plugin references it relative to root
    // when generating the entry.
    ...(runtime === "cloudflare" && options.cloudflare?.frameworkEntry
      ? { frameworkEntry: resolve(rootDir, options.cloudflare.frameworkEntry) }
      : {}),
  };
  Object.defineProperty(resolved, VULTRO_CONFIG_METADATA_KEY, {
    value: metadata,
    enumerable: false,
    configurable: true,
  });

  return resolved;
}

/** Resolves the defaults of the Bun config. */
function resolveBunConfig(
  options: VultroBunOptions | undefined,
  rootDir: string,
): ResolvedBunConfig {
  return {
    port: options?.port ?? 3000,
    hostname: options?.hostname ?? "0.0.0.0",
    dataDir: resolve(rootDir, options?.dataDir ?? ".vultro"),
  };
}

/** Resolves the defaults of the Cloud (workerd) config. */
function resolveCloudConfig(
  options: VultroCloudOptions | undefined,
  rootDir: string,
): ResolvedCloudConfig {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options?.env ?? {})) {
    env[key] = String(value);
  }
  return {
    port: options?.port ?? 8790,
    hostname: options?.hostname ?? "127.0.0.1",
    dataDir: resolve(rootDir, options?.dataDir ?? ".vultro"),
    ...(options?.workerdBin ? { workerdBin: resolve(rootDir, options.workerdBin) } : {}),
    r2: options?.r2 ?? true,
    compatibilityDate: options?.compatibilityDate ?? "2026-11-29",
    env,
  };
}

/** Merges compatibility flags, guaranteeing `nodejs_compat` is present exactly once. */
function mergeFlags(extra: string[] | undefined): string[] {
  return [...new Set(["nodejs_compat", ...(extra ?? [])])];
}

/** Translates the Cloudflare config into a wrangler config object. */
function buildWranglerConfig(
  options: VultroCloudflareOptions,
  rootDir: string,
  entrySpecifier: string,
): WranglerConfig {
  const name = options.worker.name;
  const vars: Record<string, string> = {};
  // `d1` only exists on some union branches; narrow it once here instead of in
  // every branch.
  const d1Config = (options as { d1?: VultroD1Options | false }).d1;

  if (d1Config) {
    const shards = d1Config.shards ?? 0;
    vars.VULTRO_D1_SHARD_COUNT = String(shards);
  }

  // Write the external SQL docstore mode + binding name into vars: the generated
  // entry passes docstore explicitly, but custom entries can only inspect env,
  // so keep both consistent. Only names are written, never connection strings.
  const docstore = (options as { docstore?: string }).docstore;
  const mysql = (options as { mysql?: { urlVar?: string } | boolean }).mysql;
  const usesMysql = docstore === "mysql" || Boolean(mysql);
  if (usesMysql) vars.VULTRO_DOCSTORE = "mysql";
  // Only write the variable name when the secret variable is really used.
  if (usesMysql && mysql) {
    vars.VULTRO_MYSQL_URL_VAR =
      (typeof mysql === "object" && mysql.urlVar) || "VULTRO_MYSQL_URL";
  }
  if (options.sync?.shards !== undefined) {
    vars.VULTRO_SYNC_SHARDS = String(options.sync.shards);
  }
  if (options.sync?.regions) {
    vars.VULTRO_SYNC_REGIONS = options.sync.regions;
  }
  // User variables are written last so they can override the default VULTRO_* text values.
  for (const [key, value] of Object.entries(options.env ?? {})) {
    vars[key] = String(value);
  }

  const d1Databases: NonNullable<WranglerConfig["d1_databases"]> = [];
  if (d1Config) {
    const shards = d1Config.shards ?? 0;
    if (shards > 0) {
      for (let index = 0; index < shards; index++) {
        d1Databases.push({
          binding: `VULTRO_D1_${index}`,
          database_name:
            d1Config.shardNames?.[index] ?? `${d1Config.name}-shard-${index}`,
          database_id: d1Config.databaseId ?? "replace-with-database-id",
        });
      }
    } else {
      d1Databases.push({
        binding: "VULTRO_D1",
        database_name: d1Config.name,
        database_id: d1Config.databaseId ?? "replace-with-database-id",
      });
    }
  }

  const r2Buckets: NonNullable<WranglerConfig["r2_buckets"]> = [];
  if (options.r2) {
    r2Buckets.push({
      binding: "VULTRO_R2",
      bucket_name: typeof options.r2 === "string" ? options.r2 : options.r2.name,
    });
  }

  const vectorizeIndexes: NonNullable<WranglerConfig["vectorize"]> = options.vectorize
    ? [
        {
          binding: options.vectorize.binding ?? "VULTRO_VECTORIZE",
          index_name: options.vectorize.index,
        },
      ]
    : [];

  const {
    name: workerName,
    compatibilityDate,
    compatibilityFlags,
    assets,
    placement,
    ...rest
  } = options.worker;
  void workerName;

  return {
    $schema: "./node_modules/wrangler/config-schema.json",
    name,
    ...(options.accountId ? { account_id: options.accountId } : {}),
    compatibility_date: compatibilityDate,
    compatibility_flags: mergeFlags(compatibilityFlags),
    main: entrySpecifier,
    ...rest,
    ...(assets ? { assets } : {}),
    ...(placement ? { placement } : {}),
    durable_objects: {
      bindings: [
        { name: "VULTRO_DO", class_name: "VultroDO" },
        { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
      ],
    },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: ["VultroDO", "VultroSyncDO"],
      },
    ],
    ...(d1Databases.length > 0 ? { d1_databases: d1Databases } : {}),
    ...(r2Buckets.length > 0 ? { r2_buckets: r2Buckets } : {}),
    ...(vectorizeIndexes.length > 0 ? { vectorize: vectorizeIndexes } : {}),
    vars,
  };
}

/** Always uses `/` so Windows does not produce backslash paths. */
function toPosix(path: string): string {
  return path.split(sep).join("/");
}
