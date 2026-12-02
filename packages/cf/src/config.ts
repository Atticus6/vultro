import { relative, resolve, sep } from "node:path";

/**
 * ============================================================================
 * vultro.config.ts 的 defineConfig
 * ============================================================================
 *
 * 一份应用配置可以描述多个运行时：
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
 * - `runtime` 选择当前部署真正使用的运行时；
 * - `entry` 是两种运行时共享的入口选项（prefix / docstore）；
 * - `cloudflare` / `bun` 放各自平台的专属配置；
 * - 只有 `runtime: "cloudflare"` 时才会生成 wrangler 配置对象。
 *
 * Worker 入口本身不落盘：`@vultro/vite-plugin` 在编译期注入
 * `virtual:vultro/entry`，`convex/_generated/` 保持 Convex 标准结构。
 */

/** 支持的运行时。 */
export type VultroRuntime = "cloudflare" | "bun" | "node";

/** 生成的 Worker 入口里传给 `createRuntime` 的可序列化选项。 */
export interface VultroEntryOptions {
  /** API 路由前缀，例如 `"/v1"`；空串表示不加前缀。 */
  prefix?: string;
  /** 文档存储后端；默认由 `cloudflare.d1` 配置推导。 */
  docstore?: "sqlite" | "d1" | "sharded";
  /** sharded docstore 的 shard 数量。 */
  d1ShardCount?: number;
}

/** Cloudflare 专属配置。 */
export interface VultroCloudflareOptions {
  /** 基础 Worker 配置：name / compatibilityDate / assets / placement / triggers 等。 */
  worker: {
    /** Worker 名称；DO binding 的 `worker` 字段也会用它。 */
    name: string;
    /** 兼容性日期，例如 `"2026-11-23"`。 */
    compatibilityDate: string;
    /** 额外 compatibility flags；`nodejs_compat` 会自动加上。 */
    compatibilityFlags?: string[];
    /** 静态资源与 SPA 回退；使用 wrangler 的 snake_case 字段。 */
    assets?: Record<string, unknown>;
    /** Smart Placement 等；透传给 wrangler。 */
    placement?: Record<string, unknown>;
    /** 其它 wrangler Worker 字段（triggers / limits / observability ...）。 */
    [key: string]: unknown;
  };
  /** D1 文档存储 / deployment 持久化；`false` 表示不声明 D1 绑定。 */
  d1?:
    | {
        name: string;
        /** sharded 模式的 shard 数量；0 / 省略表示单库。 */
        shards?: number;
        /** 每个 shard 的数据库名称；省略时使用 `${name}-shard-${i}`。 */
        shardNames?: string[];
        /** 部署用的 database_id；本地开发可保留占位值。 */
        databaseId?: string;
      }
    | false;
  /** R2 文件存储；传字符串等价于 `{ name }`。 */
  r2?: { name: string } | string | false;
  /** 同步分片配置；写入 `VULTRO_SYNC_SHARDS` / `VULTRO_SYNC_REGIONS`。 */
  sync?: { shards?: number; regions?: string };
  /**
   * 额外文本变量，写入 wrangler `vars`。
   *
   * 这里**只放非敏感值**。密钥（API token、admin key 等）不要写进配置：
   * 本地用 `.dev.vars`，生产用 `wrangler secret put`。
   */
  env?: Record<string, string | number | boolean>;
  /** Vectorize 索引绑定；省略 / `false` 表示不声明。 */
  vectorize?: { index: string; binding?: string } | false;
}

/** Bun 专属配置。 */
export interface VultroBunOptions {
  /** HTTP 端口，默认 3000。 */
  port?: number;
  /** 监听地址，默认 `0.0.0.0`。 */
  hostname?: string;
  /** 数据目录（SQLite + 文件字节），默认 `"<app>/.vultro"`。 */
  dataDir?: string;
}

/**
 * 用户配置（`vultro.config.ts` 的输入）。
 *
 * 参考 Nitro 的 `NitroConfig`：这里只描述**用户意图**，允许省略；默认值、
 * 平台预设和路径归一化由 `resolveVultroConfig()` 的 resolver 链完成。
 */
export interface VultroConfig {
  /** 项目根目录；默认 `process.cwd()`。 */
  root?: string;
  /** `convex/` 相对 root 的路径，默认 `"convex"`。 */
  convexDir?: string;
  /** 当前部署使用的运行时；默认 `"cloudflare"`。 */
  runtime?: VultroRuntime;
  /**
   * Worker 入口：
   * - 省略 / 传对象：由 Vite 插件在编译期注入虚拟入口；
   * - 传字符串：使用用户自己的入口文件（相对 root）。
   */
  entry?: VultroEntryOptions | string;
  /** Cloudflare 配置；`runtime: "cloudflare"` 时必填 `worker`。 */
  cloudflare?: VultroCloudflareOptions;
  /** Bun 配置；`runtime: "bun"` 时可选。 */
  bun?: VultroBunOptions;
  /** Node 配置；字段与 Bun 相同（端口 / 监听地址 / 数据目录）。 */
  node?: VultroBunOptions;
}

/**
 * 生成入口的虚拟模块 id。
 *
 * `_generated/` 保持 Convex 标准产物（api / dataModel / server / components），
 * Worker 入口不落盘，由 `@vultro/vite-plugin` 在 `resolveId` / `load` 时注入。
 */
export const VIRTUAL_ENTRY_ID = "virtual:vultro/entry";

/** 解析后的 Bun / Node 配置（带默认值）。 */
export interface ResolvedBunConfig {
  port: number;
  hostname: string;
  dataDir: string;
}

/** Node 的解析结果与 Bun 结构一致。 */
export type ResolvedNodeConfig = ResolvedBunConfig;

/** wrangler 配置的最小子集；其它字段原样透传。 */
export interface WranglerConfig {
  $schema?: string;
  name: string;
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
 * 挂在配置对象上的元数据键。
 *
 * 用**不可枚举**属性挂载，避免它被 JSON 序列化 / spread 带进其它工具；
 * Vite 插件按这个字符串键读取 `convexDir` / 入口路径即可。
 */
export const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** 配置对象上挂载的元数据。 */
export interface VultroConfigMetadata {
  /** 项目根目录（绝对路径）。 */
  rootDir: string;
  /** `convex/` 目录（绝对路径）。 */
  convexDir: string;
  /** 当前运行时。 */
  runtime: VultroRuntime;
  /** 实际使用的 Worker 入口：生成入口时为虚拟模块 id，否则是绝对路径。 */
  entryPath: string;
  /** 生成入口时传给 `createRuntime` 的选项；自定义入口时为 undefined。 */
  entryOptions: VultroEntryOptions | undefined;
  /** 入口是否由 Vite 插件在编译期注入（false 表示用户自定义入口）。 */
  generatedEntry: boolean;
  /** `runtime: "bun"` 时的解析结果（端口 / 监听地址 / 数据目录）。 */
  bun?: ResolvedBunConfig;
  /** `runtime: "node"` 时的解析结果（端口 / 监听地址 / 数据目录）。 */
  node?: ResolvedNodeConfig;
}

/** 归一化后的配置（对应 Nitro 的 `NitroOptions`）。 */
export interface VultroOptions {
  /** 当前运行时。 */
  runtime: VultroRuntime;
  /** `convex/` 绝对路径。 */
  convexDir: string;
  /** 项目根目录。 */
  rootDir: string;
  /** 入口选项（原样返回，便于工具读取）。 */
  entry: VultroEntryOptions | string | undefined;
  /** `runtime: "cloudflare"` 时的 wrangler 配置对象。 */
  wrangler?: WranglerConfig;
  /** `runtime: "bun"` 时的解析结果。 */
  bun?: ResolvedBunConfig;
  /** `runtime: "node"` 时的解析结果。 */
  node?: ResolvedNodeConfig;
  /** 挂在对象上的项目结构元数据（不可枚举）。 */
  [VULTRO_CONFIG_METADATA_KEY]?: VultroConfigMetadata;
}

/** 兼容别名：旧代码用 `VultroResolvedConfig` 指代归一化结果。 */
export type VultroResolvedConfig = VultroOptions;

/** 读取 `defineConfig` 挂载的元数据；不是 Vultro 配置时返回 undefined。 */
export function readVultroConfigMetadata(
  config: unknown,
): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * 声明 Vultro 应用配置。
 *
 * ```ts
 * export default defineConfig({
 *   convexDir: "convex",
 *   runtime: "cloudflare",
 *   entry: { prefix: "/v1", docstore: "d1" },
 *   cloudflare: {
 *     worker: { name: "play", compatibilityDate: "2026-11-23" },
 *     d1: { name: "vultro-play" },
 *     r2: { name: "vultro-play-storage" },
 *   },
 * });
 * ```
 */
export function defineConfig(config: VultroConfig): VultroConfig {
  // 与 Nitro 的 `defineConfig` 一样，只做类型收窄；默认值 / 平台预设 / 路径
  // 归一化都交给 `resolveVultroConfig()`，避免配置文件求值时产生副作用。
  return config;
}

/**
 * 归一化用户配置：默认值 → 运行时预设 → 入口 / 路径 → 平台配置。
 *
 * 对应 Nitro 的 `loadOptions()` + 一组 `resolve*Options()` resolver：
 * - `resolveRuntime`：默认 `"cloudflare"`；
 * - `resolvePaths`：rootDir / convexDir；
 * - `resolveEntry`：虚拟入口或自定义入口；
 * - `resolveCloudflare` / `resolveBun`：只解析当前 runtime 的分支。
 */
export function resolveVultroConfig(config: VultroConfig): VultroOptions {
  const options: VultroConfig = { runtime: "cloudflare", ...config };
  const runtime = options.runtime ?? "cloudflare";
  const rootDir = resolve(options.root ?? process.cwd());
  const convexDir = resolve(rootDir, options.convexDir ?? "convex");
  const generatedEntry = typeof options.entry !== "string";
  const entrySpecifier = generatedEntry
    ? VIRTUAL_ENTRY_ID
    : `./${toPosix(relative(rootDir, resolve(rootDir, options.entry as string)))}`;
  const entryPath = generatedEntry
    ? entrySpecifier
    : resolve(rootDir, options.entry as string);

  const entryOptions: VultroEntryOptions | undefined = generatedEntry
    ? {
        ...((options.entry as VultroEntryOptions | undefined) ?? {}),
        docstore:
          (options.entry as VultroEntryOptions | undefined)?.docstore ??
          (options.cloudflare?.d1 ? "d1" : "sqlite"),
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
      throw new Error('runtime: "cloudflare" 时必须提供 `cloudflare.worker` 配置。');
    }
    resolved.wrangler = buildWranglerConfig(options.cloudflare, rootDir, entrySpecifier);
  } else if (runtime === "bun") {
    resolved.bun = resolveBunConfig(options.bun, rootDir);
  } else {
    resolved.node = resolveBunConfig(options.node, rootDir);
  }

  const metadata: VultroConfigMetadata = {
    rootDir,
    convexDir,
    runtime,
    entryPath,
    entryOptions,
    generatedEntry,
    ...(resolved.bun ? { bun: resolved.bun } : {}),
    ...(resolved.node ? { node: resolved.node } : {}),
  };
  Object.defineProperty(resolved, VULTRO_CONFIG_METADATA_KEY, {
    value: metadata,
    enumerable: false,
    configurable: true,
  });

  return resolved;
}

/** 解析 Bun 配置的默认值。 */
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

/** 合并 compatibility flags，保证 `nodejs_compat` 始终存在且不重复。 */
function mergeFlags(extra: string[] | undefined): string[] {
  return [...new Set(["nodejs_compat", ...(extra ?? [])])];
}

/** 把 Cloudflare 配置翻译成 wrangler 配置对象。 */
function buildWranglerConfig(
  options: VultroCloudflareOptions,
  rootDir: string,
  entrySpecifier: string,
): WranglerConfig {
  const name = options.worker.name;
  const vars: Record<string, string> = {};

  if (options.d1) {
    const shards = options.d1.shards ?? 0;
    vars.VULTRO_D1_SHARD_COUNT = String(shards);
  }
  if (options.sync?.shards !== undefined) {
    vars.VULTRO_SYNC_SHARDS = String(options.sync.shards);
  }
  if (options.sync?.regions) {
    vars.VULTRO_SYNC_REGIONS = options.sync.regions;
  }
  // 用户变量最后写入：允许覆盖 VULTRO_* 的默认文本值。
  for (const [key, value] of Object.entries(options.env ?? {})) {
    vars[key] = String(value);
  }

  const d1Databases: NonNullable<WranglerConfig["d1_databases"]> = [];
  if (options.d1) {
    const shards = options.d1.shards ?? 0;
    if (shards > 0) {
      for (let index = 0; index < shards; index++) {
        d1Databases.push({
          binding: `VULTRO_D1_${index}`,
          database_name:
            options.d1.shardNames?.[index] ?? `${options.d1.name}-shard-${index}`,
          database_id: options.d1.databaseId ?? "replace-with-database-id",
        });
      }
    } else {
      d1Databases.push({
        binding: "VULTRO_D1",
        database_name: options.d1.name,
        database_id: options.d1.databaseId ?? "replace-with-database-id",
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

/** 统一用 `/`，避免 Windows 下生成反斜杠路径。 */
function toPosix(path: string): string {
  return path.split(sep).join("/");
}
